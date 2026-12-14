import type { SelectionCard } from "../interaction/selection.js";
import * as Lark from "@larksuiteoapi/node-sdk";
import { normalizeFeishuMessage } from "./events.js";
import type { DownloadedImage, FeishuMessage, HistoryRequest, HistoryPage, SentMessage, FeishuHandlers } from "./types.js";
import { FeishuDirectory, type FeishuUserSearch } from "./directory.js";
import { buildFeishuCard, splitCardText, type OutboundMessage } from "./cards.js";
import type { Config } from "../config.js";
import type { ChatMode } from "./types.js";


type UnknownRecord = Record<string, unknown>;
type BotInfoResponse = {
  code?: number;
  msg?: string;
  bot?: { open_id?: string };
};

const record = (value: unknown): UnknownRecord => (value && typeof value === "object" ? value as UnknownRecord : {});
const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const apiError = (action: string, error: unknown): Error => {
  // 只保留飞书业务错误码和描述，避免 SDK 异常对象把鉴权 Header 写入日志。
  const data = record(record(record(error).response).data);
  return new Error(`${action}: ${String(data.code ?? "unknown")} ${optionalString(data.msg) ?? "请求失败"}`);
};
const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};


/** 封装飞书 SDK 边界，对上层只暴露消息、群信息、历史、表情和图片能力。 */
export class FeishuGateway {
  readonly platform = "feishu" as const;
  private readonly client?: Lark.Client;
  private ws?: Lark.WSClient;
  private readonly directory = new FeishuDirectory(this);

  constructor(
    private readonly config: Config["feishu"],
    private readonly agentName = "LarkMesh",
  ) {
    if (config.enabled) {
      this.client = new Lark.Client({
        appId: config.appId!,
        appSecret: config.appSecret!,
        loggerLevel: Lark.LoggerLevel.fatal,
        logger: silentLogger,
      });
    }
  }

  /** 内部机器人 API 边界；模型只能通过各业务 Tool 的固定路由调用。 */
  async requestBot<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "PATCH",
    url: string,
    params?: Record<string, unknown>,
    data?: unknown,
  ): Promise<T> {
    if (!this.client) throw new Error("飞书未启用");
    let response;
    try {
      response = await this.client.request<{ code?: number; msg?: string; data?: T }>({
        method, url, params, data,
      });
    } catch (error) {
      throw apiError("飞书机器人操作失败", error);
    }
    if (response.code !== 0 || response.data === undefined) {
      throw new Error(`飞书机器人操作失败: ${response.code ?? "unknown"} ${response.msg ?? "无数据返回"}`);
    }
    return response.data;
  }

  /** 上传附件仅使用应用凭据，返回可供发送或文档引用的资源标识。 */
  async uploadBotFile(kind: "image" | "file" | "drive", name: string, file: Buffer, folderToken?: string) {
    if (!this.client) throw new Error("飞书未启用");
    try {
      if (kind === "image") {
        const result = await this.client.im.v1.image.create({ data: { image_type: "message", image: file } });
        if (!result?.image_key) throw new Error("上传图片未返回 image_key");
        return { image_key: result.image_key };
      }
      if (kind === "file") {
        const result = await this.client.im.v1.file.create({ data: { file_type: "stream", file_name: name, file } });
        if (!result?.file_key) throw new Error("上传附件未返回 file_key");
        return { file_key: result.file_key };
      }
      if (!folderToken) throw new Error("云盘上传必须指定 folderToken");
      const result = await this.client.drive.v1.file.uploadAll({
        data: { file_name: name, parent_type: "explorer", parent_node: folderToken, size: file.length, file },
      });
      if (!result?.file_token) throw new Error("上传云盘文件未返回 file_token");
      return result;
    } catch (error) {
      if (record(error).response) throw apiError("飞书机器人上传失败", error);
      throw error;
    }
  }

  /** 分块下载并限制总量；业务 Tool 在成功下载后才创建目标文件。 */
  async replyAttachment(messageId: string, kind: "file" | "image", name: string, data: Buffer, inThread: boolean) {
    const upload = await this.uploadBotFile(kind, name, data);
    return this.requestBot("POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, undefined, {
      msg_type: kind,
      content: JSON.stringify(upload),
      reply_in_thread: inThread,
    });
  }

  async downloadAttachment(messageId: string, key: string) {
    return { data: await this.downloadBotFile(key, messageId) };
  }

  async downloadBotFile(token: string, messageId?: string, kind: "image" | "file" = "file"): Promise<Buffer> {
    if (!this.client) throw new Error("飞书未启用");
    try {
      const resource = messageId
        ? await this.client.im.v1.messageResource.get({ path: { message_id: messageId, file_key: token }, params: { type: kind } })
        : await this.client.drive.v1.file.download({ path: { file_token: token } });
      const stream = resource.getReadableStream();
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const value of stream) {
          const chunk = Buffer.from(value);
          size += chunk.length;
          if (size > 20 * 1024 * 1024) throw new Error("文件超过 20 MB 限制");
          chunks.push(chunk);
        }
      } finally { stream.destroy(); }
      return Buffer.concat(chunks);
    } catch (error) {
      if (record(error).response) throw apiError("飞书机器人下载失败", error);
      throw error;
    }
  }

  /** 获取当前应用机器人身份，供群聊 @ 判断使用；配置值优先避免重复请求。 */
  async resolveBotOpenId(): Promise<string | undefined> {
    if (!this.client) return undefined;
    if (this.config.botOpenId) return this.config.botOpenId;
    const response = await this.client.request<BotInfoResponse>({
      url: "/open-apis/bot/v3/info",
      method: "GET",
    });
    if (response.code !== 0 || !response.bot?.open_id) {
      throw new Error(`获取飞书机器人身份失败: ${response.code ?? "unknown"} ${response.msg ?? ""}`);
    }
    return response.bot.open_id;
  }

  get connectionState() { return this.ws?.getConnectionStatus().state ?? "idle"; }

  stop(): void {
    this.ws?.close();
    this.ws = undefined;
  }

  /** 启动飞书长连接，并把原始事件异步交给业务层处理。 */
  start(handlers: FeishuHandlers): void {
    if (!this.config.enabled) return;
    this.ws = new Lark.WSClient({
      appId: this.config.appId!,
      appSecret: this.config.appSecret!,
      loggerLevel: Lark.LoggerLevel.info,
    });
    void this.ws.start({
      eventDispatcher: new Lark.EventDispatcher({}).register({
        "card.action.trigger": async (data: unknown) => {
          type Action = { operator?: { open_id?: string }; action?: { value?: { larkmesh_selection?: string } } };
          const payload = data as Action & { event?: Action };
          const action = payload.event ?? payload;
          const token = action.action?.value?.larkmesh_selection;
          if (!token || !action.operator?.open_id) return {};
          const status = handlers.onSelection?.(action.operator.open_id, token);
          return { toast: {
            type: status === "selected" ? "success" : "warning",
            content: status === "selected" ? "已收到选择" : status === "forbidden" ? "只有发起人可以选择" : "选择已结束",
          } };
        },
        "im.message.receive_v1": async (data) => {
          // shortcut: 长连接需 3 秒内确认，失败靠日志与人工重放；接任务队列后再做可靠重试。
          void handlers.onMessage(data).catch((error) => console.error("feishu message failed", error));
        },
        "im.chat.member.bot.added_v1": async (data) => {
          void handlers.onBotAdded(data).catch((error) => console.error("feishu bot-added event failed", error));
        },
      }),
    });
  }

  /** 以 Card 2.0 回复指定消息；超长文本按飞书卡片安全长度拆分。 */
  async publishSelection(messageId: string, selection: SelectionCard, inThread: boolean) {
    const card = {
      schema: "2.0",
      config: { enable_forward: false },
      body: { elements: [
        { tag: "div", text: { tag: "plain_text", content: selection.question } },
        ...selection.options.map(({ label, token }) => ({
          tag: "button",
          text: { tag: "plain_text", content: label },
          behaviors: [{ type: "callback", value: { larkmesh_selection: token } }],
        })),
      ] },
    };
    return this.requestBot("POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, undefined, {
      msg_type: "interactive",
      content: JSON.stringify(card),
      reply_in_thread: inThread,
    });
  }

  async updateReplyCard(messageId: string, text: string, cardId?: string, inThread = false): Promise<string> {
    if (!this.client) throw new Error("飞书未启用");
    const content = JSON.stringify(buildFeishuCard({ kind: "answer", text }, this.agentName));
    if (cardId) {
      const updated = await this.client.im.v1.message.patch({ path: { message_id: cardId }, data: { content } });
      if (updated.code !== 0) throw new Error(`飞书卡片更新失败：${updated.code}`);
      return cardId;
    }
    const sent = await this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { msg_type: "interactive", content, reply_in_thread: inThread },
    });
    if (sent.code !== 0 || !sent.data?.message_id) throw new Error(`飞书卡片创建失败：${sent.code}`);
    return sent.data.message_id;
  }

  async reply(messageId: string, message: OutboundMessage): Promise<void> {
    if (!this.client) {
      console.info("feishu disabled; reply", { messageId, kind: message.kind });
      return;
    }
    for (const chunk of splitCardText(message.text)) {
      const response = await this.client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          content: JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName)),
          msg_type: "interactive",
        },
      });
      if (response.code !== 0) {
        throw new Error(`飞书回复失败: ${response.code} ${response.msg ?? ""}`);
      }
    }
  }

  /** 主动向群聊发送卡片，主要用于机器人进群欢迎语。 */
  async send(chatId: string, message: OutboundMessage): Promise<SentMessage> {
    if (!this.client) throw new Error("飞书未启用，无法主动发送消息");
    const chunk = splitCardText(message.text)[0] ?? "（无内容）";
    const response = await this.client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        content: JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName)),
        msg_type: "interactive",
      },
    });
    if (response.code !== 0 || !response.data?.message_id) {
      throw new Error(`飞书主动发送失败: ${response.code} ${response.msg ?? ""}`);
    }
    return {
      messageId: response.data.message_id,
      rootId: response.data.root_id,
      threadId: response.data.thread_id,
    };
  }

  /** 按授权部门和独立用户完整匹配姓名，返回查询覆盖情况。 */
  async searchUsers(query: string, limit = 10): Promise<FeishuUserSearch> {
    if (!this.client) throw new Error("飞书未启用，无法查询用户");
    return this.directory.search(query, limit);
  }

  /** 使用当前应用机器人向用户或群聊主动发送卡片，并返回真实 message_id。 */
  async sendTo(
    receiveIdType: "open_id" | "chat_id",
    receiveId: string,
    message: OutboundMessage,
    uuid?: string,
  ): Promise<SentMessage & { messageIds: string[] }> {
    if (!this.client) throw new Error("飞书未启用，无法主动发送消息");
    let first: SentMessage | undefined;
    const messageIds: string[] = [];
    for (const chunk of splitCardText(message.text)) {
      let response;
      try {
        response = await this.client.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: {
            receive_id: receiveId,
            uuid: uuid ? `${uuid}-${messageIds.length}` : undefined,
            content: JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName)),
            msg_type: "interactive",
          },
        });
      } catch (error) {
        throw apiError("飞书机器人发送失败", error);
      }
      if (response.code !== 0 || !response.data?.message_id) {
        throw new Error(`飞书机器人发送失败: ${response.code} ${response.msg ?? ""}`);
      }
      first ??= {
        messageId: response.data.message_id,
        rootId: response.data.root_id,
        threadId: response.data.thread_id,
      };
      messageIds.push(response.data.message_id);
    }
    if (!first) throw new Error("飞书机器人发送内容为空");
    return { ...first, messageIds };
  }

  /** 主动发送定时任务结果；话题群回复原话题根消息，普通群和私聊按 chat_id 发送。 */
  async sendScheduled(
    target: { chatId: string; rootMessageId?: string },
    message: OutboundMessage,
  ): Promise<SentMessage & { messageIds: string[] }> {
    if (!this.client) throw new Error("飞书未启用，无法推送定时任务结果");
    let first: SentMessage | undefined;
    const messageIds: string[] = [];
    for (const chunk of splitCardText(message.text)) {
      if (target.rootMessageId) {
        const response = await this.client.im.v1.message.reply({
          path: { message_id: target.rootMessageId },
          data: {
            content: JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName)),
            msg_type: "interactive",
            reply_in_thread: true,
          },
        });
        if (response.code !== 0 || !response.data?.message_id) {
          throw new Error(`飞书话题推送失败: ${response.code} ${response.msg ?? ""}`);
        }
        first ??= {
          messageId: response.data.message_id,
          rootId: response.data.root_id,
          threadId: response.data.thread_id,
        };
        messageIds.push(response.data.message_id);
        continue;
      }
      const response = await this.client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: target.chatId,
          content: JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName)),
          msg_type: "interactive",
        },
      });
      if (response.code !== 0 || !response.data?.message_id) {
        throw new Error(`飞书定时任务推送失败: ${response.code} ${response.msg ?? ""}`);
      }
      first ??= {
        messageId: response.data.message_id,
        rootId: response.data.root_id,
        threadId: response.data.thread_id,
      };
      messageIds.push(response.data.message_id);
    }
    if (!first) throw new Error("飞书定时任务结果为空");
    return { ...first, messageIds };
  }

  /** 添加消息表情并返回 reaction_id，供后续替换 Typing 状态。 */
  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    if (!this.client) return undefined;
    const response = await this.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    if (response.code !== 0 || !response.data?.reaction_id) {
      throw new Error(`添加飞书表情回复失败: ${response.code ?? "unknown"} ${response.msg ?? ""}`);
    }
    return response.data.reaction_id;
  }

  /** 删除指定消息表情。 */
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!this.client) return;
    const response = await this.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
    if (response.code !== 0) {
      throw new Error(`删除飞书表情回复失败: ${response.code} ${response.msg ?? ""}`);
    }
  }

  /** 判断群聊是普通群还是话题群，决定后续会话 scope 的粒度。 */
  async getChatMode(chatId: string): Promise<ChatMode> {
    if (!this.client) throw new Error("飞书未启用，无法读取群信息");
    const response = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
    if (response.code !== 0 || !response.data) {
      throw new Error(`获取飞书群信息失败: ${response.code} ${response.msg ?? ""}`);
    }
    return response.data.chat_mode === "topic" || response.data.group_message_type === "thread"
      ? "topic"
      : "group";
  }

  /** 按 message_id 读取单条消息，供引用链递归解析。 */
  async getMessage(messageId: string): Promise<FeishuMessage | undefined> {
    if (!this.client) throw new Error("飞书未启用，无法读取引用消息");
    let response;
    try {
      response = await this.client.im.v1.message.get({
        params: { with_sender_name: true },
        path: { message_id: messageId },
      });
    } catch (error) {
      throw apiError("读取飞书消息失败", error);
    }
    if (response.code !== 0) {
      throw new Error(`读取飞书消息失败: ${response.code} ${response.msg ?? ""}`);
    }
    const item = response.data?.items?.[0];
    return item ? normalizeFeishuMessage(item) : undefined;
  }

  /** 分页读取指定群或话题的历史，默认按时间倒序返回原始页。 */
  async listHistory(request: HistoryRequest): Promise<HistoryPage> {
    if (!this.client) throw new Error("飞书未启用，无法读取会话历史");
    const beforeTime = Number(request.beforeTime);
    let response;
    try {
      response = await this.client.im.v1.message.list({
        params: {
          container_id_type: request.threadId ? "thread" : "chat",
          container_id: request.threadId ?? request.chatId,
          end_time: request.threadId || !Number.isFinite(beforeTime)
            ? undefined
            : String(Math.floor(beforeTime / 1000)),
          sort_type: "ByCreateTimeDesc",
          page_size: request.limit,
          page_token: request.pageToken,
          with_sender_name: true,
        },
      });
    } catch (error) {
      throw apiError("读取飞书会话历史失败", error);
    }
    if (response.code !== 0) {
      throw new Error(`读取飞书会话历史失败: ${response.code} ${response.msg ?? ""}`);
    }
    return {
      messages: (response.data?.items ?? []).map(normalizeFeishuMessage),
      hasMore: response.data?.has_more === true,
      pageToken: response.data?.page_token,
    };
  }

  /** 流式下载飞书消息图片，同时限制大小并按文件头校验真实格式。 */
  async downloadImage(messageId: string, imageKey: string): Promise<DownloadedImage> {
    if (!this.client) throw new Error("飞书未启用，无法下载图片");
    const resource = await this.client.im.v1.messageResource.get({
      params: { type: "image" },
      path: { message_id: messageId, file_key: imageKey },
    });
    const stream = resource.getReadableStream();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const value of stream) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        size += chunk.length;
        if (size > this.config.maxImageBytes) {
          throw new Error(`消息图片超过 ${this.config.maxImageBytes} 字节限制`);
        }
        chunks.push(chunk);
      }
    } finally {
      stream.destroy();
    }
    const data = Buffer.concat(chunks);
    const mimeType = detectImageMimeType(data);
    if (!mimeType) throw new Error("消息图片格式暂不支持");
    return { type: "image", data: data.toString("base64"), mimeType };
  }
}

/** 使用文件签名识别允许的图片格式，不信任远端 Content-Type。 */
export const detectImageMimeType = (data: Buffer): string | undefined => {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  return undefined;
};
