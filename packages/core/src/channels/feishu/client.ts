/** 封装飞书 SDK，为会话与渠道工具提供消息和资源操作。 */
import type { ChannelToolContext, ToolChannel } from "../../tools/tool.js";
import { createFeishuTools } from "./tools/index.js";
import {
  readLimitedStream, detectImageMimeType, scopeKind, type Channel, type ChannelHandlers, type MessageSource, type ChatMode, type DownloadedImage,
  type HistoryMessage, type HistoryRequest, type HistoryPage, type OutboundMessage, type SentMessage,
} from "../channel.js";
import type { SelectionCard } from "../../interaction/selection.js";
import * as Lark from "@larksuiteoapi/node-sdk";
import { normalizeBotAddedEvent, normalizeFeishuEvent, normalizeFeishuMessage, record, optionalString } from "./events.js";
import { FeishuDirectory, type FeishuUserSearch } from "./directory.js";
import { buildFeishuCard, splitCardText } from "./cards.js";
import type { Config } from "../../config.js";

type BotInfoResponse = {
  code?: number;
  msg?: string;
  bot?: { open_id?: string };
};

/** 提取业务错误信息，避免记录携带鉴权头的 SDK 异常。 */
const apiError = (action: string, error: unknown): Error => {
  const data = record(record(record(error).response).data);
  return new Error(`${action}: ${String(data.code ?? "unknown")} ${optionalString(data.msg) ?? "请求失败"}`);
};

/** 统一处理飞书 SDK 请求异常和业务错误码，成功结果由调用方按接口检查必需字段。 */
async function checked<T extends { code?: number; msg?: string }>(action: string, request: Promise<T>): Promise<T> {
  const response = await request.catch((error) => { throw apiError(action, error); });
  if (response.code !== 0) throw new Error(`${action}: ${response.code ?? "unknown"} ${response.msg ?? ""}`);
  return response;
}

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};


/** 封装飞书长连接、消息交互和机器人资源访问，供会话和飞书工具复用。 */
export class FeishuGateway implements Channel, ToolChannel {
  readonly platform = "feishu" as const;
  private readonly sdk: Lark.Client;
  private closed = false;
  private ws?: Lark.WSClient;
  private readonly directory = new FeishuDirectory(this);

  /** 创建时校验启用状态和凭据，长连接由 start 单独建立。 */
  constructor(
    private readonly config: Config["feishu"],
    private readonly agentName = "LarkMesh",
  ) {
    if (!config.enabled || !config.appId || !config.appSecret) throw new Error("飞书未启用或缺少应用凭据");
    this.sdk = new Lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      loggerLevel: Lark.LoggerLevel.fatal,
      logger: silentLogger,
    });
  }

  /** 连接停用后，正在运行的工具也不能再用旧凭据发起下一次请求。 */
  private get client() {
    if (this.closed) throw new Error("飞书连接已关闭");
    return this.sdk;
  }

  /** 内部机器人 API 边界；模型只能通过各业务 Tool 的固定路由调用。 */
  async requestBot<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "PATCH",
    url: string,
    params?: Record<string, unknown>,
    data?: unknown,
  ): Promise<T> {
    const response = await checked("飞书机器人操作失败", this.client.request<{ code?: number; msg?: string; data?: T }>({
      method, url, params, data,
    }));
    if (response.data === undefined) throw new Error("飞书机器人操作失败: 无数据返回");
    return response.data;
  }

  /** 上传附件仅使用应用凭据，返回可供发送或文档引用的资源标识。 */
  async uploadBotFile(kind: "image" | "file" | "drive", name: string, file: Buffer, folderToken?: string) {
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

  /** 飞书表格与文档共用同一个工作区边界。 */
  createTools({ workspace, interactive, readOnly }: ChannelToolContext) {
    return createFeishuTools(this, workspace, interactive, readOnly);
  }

  /** 回复到原消息，话题群保留线程。 */
  async sendFile(source: MessageSource, kind: "file" | "image", name: string, data: Buffer) {
    const { messageId } = source;
    const upload = await this.uploadBotFile(kind, name, data);
    return this.requestBot("POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, undefined, {
      msg_type: kind,
      content: JSON.stringify(upload),
      reply_in_thread: scopeKind(source.scope) === "topic",
    });
  }

  /** 用原消息和文件键定位聊天附件。 */
  async downloadAttachment(messageId: string, key: string) {
    return { data: await this.downloadBotFile(key, messageId) };
  }

  /** 流式读取聊天资源或云盘文件，在累积数据时检查大小上限。 */
  async downloadBotFile(token: string, messageId?: string, kind: "image" | "file" = "file", maxBytes = 20 * 1024 * 1024): Promise<Buffer> {
    try {
      const resource = messageId
        ? await this.client.im.v1.messageResource.get({ path: { message_id: messageId, file_key: token }, params: { type: kind } })
        : await this.client.drive.v1.file.download({ path: { file_token: token } });
      return await readLimitedStream(resource.getReadableStream(), maxBytes);
    } catch (error) {
      if (record(error).response) throw apiError("飞书机器人下载失败", error);
      throw error;
    }
  }

  /** 获取当前应用机器人身份，供群聊 @ 判断使用；配置值优先避免重复请求。 */
  private async resolveBotOpenId(): Promise<string> {
    if (this.config.botOpenId) return this.config.botOpenId;
    const response = await checked("获取飞书机器人身份失败", this.client.request<BotInfoResponse>({
      url: "/open-apis/bot/v3/info", method: "GET",
    }));
    if (!response.bot?.open_id) throw new Error("获取飞书机器人身份失败: 缺少 open_id");
    return response.bot.open_id;
  }

  /** 未建立长连接时向后台报告空闲状态。 */
  get connectionState() { return this.ws?.getConnectionStatus().state ?? "idle"; }

  /** 关闭飞书长连接并解除当前实例引用。 */
  stop(): void {
    this.closed = true;
    this.ws?.close();
    this.ws = undefined;
  }

  /** 查询机器人身份后再次确认连接仍有效，避免凭据切换后启动旧连接。 */
  async start(handlers: ChannelHandlers, current: () => boolean): Promise<void> {
    const botOpenId = await this.resolveBotOpenId();
    if (!current()) return;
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
          const status = handlers.onSelection(action.operator.open_id, token);
          return { toast: {
            type: status === "selected" ? "success" : "warning",
            content: status === "selected" ? "已收到选择" : status === "forbidden" ? "只有发起人可以选择" : "选择已结束",
          } };
        },
        "im.message.receive_v1": async (data) => {
          // 先确认长连接回调，异步解析与处理的异常统一记录。
          void Promise.resolve().then(() => handlers.onMessage(normalizeFeishuEvent(data, botOpenId)))
            .catch((error) => console.error("feishu message failed", error));
        },
        "im.chat.member.bot.added_v1": async (data) => {
          void Promise.resolve().then(() => handlers.onWelcome(normalizeBotAddedEvent(data)))
            .catch((error) => console.error("feishu bot-added event failed", error));
        },
      }),
    });
  }

  /** 用消息 ID 发卡，保持原话题的回复关系。 */
  async sendSelection(source: MessageSource, selection: SelectionCard) {
    const { messageId } = source;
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
      reply_in_thread: scopeKind(source.scope) === "topic",
    });
  }

  /** 首次创建进度卡片，后续刷新同一条消息。 */
  async updateReplyCard(messageId: string, text: string, cardId?: string, inThread = false): Promise<string> {
    const content = JSON.stringify(buildFeishuCard({ kind: "answer", text }, this.agentName));
    if (cardId) {
      await checked("飞书卡片更新失败", this.client.im.v1.message.patch({ path: { message_id: cardId }, data: { content } }));
      return cardId;
    }
    const sent = await checked("飞书卡片创建失败", this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { msg_type: "interactive", content, reply_in_thread: inThread },
    }));
    if (!sent.data?.message_id) throw new Error("飞书卡片创建失败: 缺少 message_id");
    return sent.data.message_id;
  }

  /** 将通用回复渲染为当前消息的卡片回复。 */
  async reply(messageId: string, message: OutboundMessage): Promise<void> {
    await this.sendCards({ messageId }, message);
  }

  /** 主动发送到已知群聊，首条回执提供欢迎话题的根消息。 */
  send(chatId: string, message: OutboundMessage): Promise<SentMessage> {
    return this.sendTo("chat_id", chatId, message);
  }

  /** 按授权部门和独立用户完整匹配姓名，返回查询覆盖情况。 */
  async searchUsers(query: string, limit = 10): Promise<FeishuUserSearch> {
    return this.directory.search(query, limit);
  }

  /** 使用当前应用机器人向用户或群聊主动发送卡片，并返回真实 message_id。 */
  async sendTo(
    receiveIdType: "open_id" | "chat_id",
    receiveId: string,
    message: OutboundMessage,
    uuid?: string,
  ): Promise<SentMessage & { messageIds: string[] }> {
    return this.sendCards({ receiveIdType, receiveId, uuid }, message);
  }

  /** 仅话题任务回复指定根消息，普通群和私聊使用聊天 ID。 */
  sendScheduled(target: { chatId: string; rootMessageId?: string }, message: OutboundMessage) {
    return target.rootMessageId
      ? this.sendCards({ messageId: target.rootMessageId, inThread: true }, message)
      : this.sendTo("chat_id", target.chatId, message);
  }

  /** 统一分段、卡片渲染和回执收集。同一次工具重试复用对应分段的幂等标识。 */
  private async sendCards(
    target: { messageId: string; inThread?: boolean } | { receiveIdType: "open_id" | "chat_id"; receiveId: string; uuid?: string },
    message: OutboundMessage,
  ) {
    let first: SentMessage | undefined;
    const messageIds: string[] = [];
    for (const chunk of splitCardText(message.text)) {
      const messages = this.client.im.v1.message;
      const content = JSON.stringify(buildFeishuCard({ ...message, text: chunk }, this.agentName));
      const response = await checked("飞书机器人发送失败", "messageId" in target
        ? messages.reply({
          path: { message_id: target.messageId },
          data: { msg_type: "interactive", content, reply_in_thread: target.inThread },
        })
        : messages.create({
          params: { receive_id_type: target.receiveIdType },
          data: { msg_type: "interactive", content, receive_id: target.receiveId,
            uuid: target.uuid ? `${target.uuid}-${messageIds.length}` : undefined },
        }));
      if (!response.data?.message_id) throw new Error("飞书机器人发送失败: 缺少 message_id");
      const { message_id: messageId, root_id: rootId, thread_id: threadId } = response.data;
      first ??= { messageId, rootId, threadId };
      messageIds.push(messageId);
    }
    if (!first) throw new Error("飞书机器人发送内容为空");
    return { ...first, messageIds };
  }

  /** 添加消息表情并返回 reaction_id，供后续替换 Typing 状态。 */
  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    const response = await checked("添加飞书表情回复失败", this.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    }));
    if (!response.data?.reaction_id) throw new Error("添加飞书表情回复失败: 缺少 reaction_id");
    return response.data.reaction_id;
  }

  /** 删除指定消息表情。 */
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await checked("删除飞书表情回复失败", this.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    }));
  }

  /** 判断群聊是普通群还是话题群，决定后续会话 scope 的粒度。 */
  async getChatMode(chatId: string): Promise<ChatMode> {
    const response = await checked("获取飞书群信息失败", this.client.im.v1.chat.get({ path: { chat_id: chatId } }));
    if (!response.data) throw new Error("获取飞书群信息失败: 无数据返回");
    return response.data.chat_mode === "topic" || response.data.group_message_type === "thread"
      ? "topic"
      : "group";
  }

  /** 按 message_id 读取单条消息，供引用链递归解析。 */
  async getMessage(messageId: string): Promise<HistoryMessage | undefined> {
    const response = await checked("读取飞书消息失败", this.client.im.v1.message.get({
      params: { with_sender_name: true },
      path: { message_id: messageId },
    }));
    const item = response.data?.items?.[0];
    return item ? normalizeFeishuMessage(item) : undefined;
  }

  /** 分页读取指定群或话题的历史，默认按时间倒序返回原始页。 */
  async listHistory(request: HistoryRequest): Promise<HistoryPage> {
    const beforeTime = Number(request.beforeTime);
    const response = await checked("读取飞书会话历史失败", this.client.im.v1.message.list({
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
    }));
    return {
      messages: (response.data?.items ?? []).map(normalizeFeishuMessage),
      hasMore: response.data?.has_more === true,
      pageToken: response.data?.page_token,
    };
  }

  /** 流式下载飞书消息图片，同时限制大小并按文件头校验真实格式。 */
  async downloadImage(messageId: string, imageKey: string): Promise<DownloadedImage> {
    const data = await this.downloadBotFile(imageKey, messageId, "image", this.config.maxImageBytes);
    const mimeType = detectImageMimeType(data);
    if (!mimeType) throw new Error("消息图片格式暂不支持");
    return { data, mimeType };
  }
}
