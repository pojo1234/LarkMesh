/** 对接企微长连接，处理消息帧、流式回复和机器人主动投递。 */
import type { ChannelToolContext, ToolChannel } from "../../tools/tool.js";
import { createWecomTools } from "./tools.js";
import { botScopeKind, detectImageMimeType, type Channel, type MessageSource, type OutboundMessage, type DownloadedImage, type SentMessage, type ChannelHandlers } from "../channel.js";
import { stableId } from "../../storage.js";
import {
  WSClient,
  TemplateCardType,
  type WsFrame,
} from "@wecom/aibot-node-sdk";
import { selectionKey, selectionTokenFromKey, type SelectionCard } from "../../interaction/selection.js";
import type { ScheduledDeliveryTarget } from "../../scheduled/types.js";
import type { Config } from "../../config.js";
import { normalizeWecomMessage } from "./events.js";

const MAX_STREAM_BYTES = 20_480;

/** 按消息 ID 生成稳定标识，确保进度和终态归入同一条回复。 */
const generateStreamId = (messageId: string): string =>
  `sid_${stableId(messageId)}`;

/** 截断前预留后缀字节，并避免从 UTF-8 连续字节中间切断。 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const suffix = `\n\n---\n⚠️ 回复已超过 ${maxBytes} 字节上限，内容已截断`;
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");
  const buffer = Buffer.from(text, "utf-8");
  if (buffer.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes - suffixBytes);
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return `${buffer.subarray(0, end).toString("utf-8")}${suffix}`;
}

/** 对主动发送正文中的 HTML 特殊字符转义。 */
function formatWecomMarkdown(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** 管理企微机器人长连接，将回调帧关联到流式回复、卡片及附件。 */
export class WecomGateway implements Channel, ToolChannel {
  readonly platform = "wecom" as const;
  private readonly ws: WSClient;
  private readonly frameByMsgid = new Map<string, WsFrame["headers"]>();
  private _authenticated = false;
  private _connected = false;

  /** 用机器人 ID 隔离不同应用的会话。 */
  readonly botId: string;

  /** 报告 SDK 是否已完成机器人认证。 */
  get isAuthenticated(): boolean {
    return this._authenticated;
  }

  /** 连接和认证同时有效才视为可用。 */
  get isConnected(): boolean {
    return this._authenticated && this._connected;
  }

  /** 为已启用的机器人配置 SDK 心跳与重连次数。 */
  constructor(config: Config["wecom"]) {
    if (!config.enabled) throw new Error("企微渠道关闭时不应创建 WecomGateway");
    this.botId = config.botId!;
    this.ws = new WSClient({
      botId: this.botId,
      secret: config.secret!,
      heartbeatInterval: 30_000,
      maxReconnectAttempts: 20,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
  }

  /** 只订阅 SDK 的通用消息事件。进会话和卡片点击使用独立事件回调。 */
  start(handlers: ChannelHandlers): void {
    if (this._connected) return;

    this.ws.on("authenticated", () => {
      this._authenticated = true;
      console.info("wecom_authenticated", { botId: this.botId });
    });

    this.ws.on("disconnected", (reason: string) => {
      this._authenticated = false;
      console.warn("wecom_disconnected", { reason, botId: this.botId });
    });

    this.ws.on("reconnecting", (attempt: number) => {
      console.info("wecom_reconnecting", { attempt, botId: this.botId });
    });

    this.ws.on("error", (error: Error) => {
      console.error("wecom_error", { message: error.message, botId: this.botId });
    });

    this.ws.on("message", async ({ body, headers }) => {
      if (!body || this.frameByMsgid.has(body.msgid)) return;
      try {
        const message = normalizeWecomMessage(body);
        this.frameByMsgid.set(message.messageId, headers);
        await handlers.onMessage(message);
      } catch (error) {
        console.error("wecom_message_failed", { messageId: body.msgid, error });
      } finally {
        // 流式回复和附件回传均在 onMessage 内完成，处理结束即释放 SDK 回调上下文。
        this.frameByMsgid.delete(body.msgid);
      }
    });

    this.ws.on("event.enter_chat", async ({ body }) => {
      if (!body?.chatid || !body.from?.userid) return;
      await handlers.onWelcome({ chatId: body.chatid, senderOpenId: body.from.userid }).catch((error) => {
        console.error("wecom_enter_chat_failed", { chatId: body.chatid, userId: body.from.userid, error });
      });
    });

    this.ws.on("event.template_card_event", (frame) => {
      const body = frame.body;
      if (!body) return;
      const event = body.event as typeof body.event & { template_card_event?: typeof body.event };
      const detail = event?.template_card_event ?? event;
      const token = detail?.event_key;
      if (!token) console.warn("企微单选事件缺少按钮标识", Object.keys(event ?? {}));
      const selectionToken = selectionTokenFromKey(token);
      if (!selectionToken || !body.from?.userid) return;
      const taskId = selectionToken.split(":", 1)[0];
      if (detail.task_id && detail.task_id !== taskId) return;
      const status = handlers.onSelection(body.from.userid, selectionToken);
      if (status !== "selected") return;
      void this.ws.updateTemplateCard({ headers: frame.headers }, {
        card_type: TemplateCardType.TextNotice,
        task_id: taskId,
        main_title: { title: "已收到选择" },
        card_action: { type: 1, url: "https://work.weixin.qq.com/" },
      }).catch((error) => console.warn("wecom_selection_card_update_failed", error));
    });

    this.ws.connect();
    this._connected = true;
    console.info("wecom_started", { botId: this.botId });
  }

  /** 断开长连接并清理不再有效的回调帧。 */
  stop(): void {
    this._connected = false;
    this._authenticated = false;
    this.ws.disconnect();
    this.frameByMsgid.clear();
  }

  /** 所有帧按原消息生成同一个流标识，按字节截断后发送。 */
  private async sendStream(messageId: string, text: string, finish: boolean) {
    const headers = this.frameByMsgid.get(messageId);
    if (!headers) throw new Error("企微回复上下文已失效");
    await this.ws.replyStream({ headers }, generateStreamId(messageId), truncateUtf8Bytes(text, MAX_STREAM_BYTES), finish);
  }

  /** 处理中首帧和工具进度都保持流开启。 */
  updateProgress(messageId: string, text: string) {
    return this.sendStream(messageId, text, false);
  }

  /** 普通回答、命令和错误走相同的流终态。 */
  reply(messageId: string, message: OutboundMessage) {
    return this.sendStream(messageId, message.text, true);
  }

  /** URL 和解密密钥仅交给 SDK，图片沿用更小的下载上限。 */
  async downloadAttachment(_messageId: string, key: string, maxBytes = 10 * 1024 * 1024) {
    const { url, aesKey } = JSON.parse(key) as { url: string; aesKey?: string };
    if (!url) throw new Error("企微附件缺少 url");
    const { buffer, filename } = await this.ws.downloadFile(url, aesKey);
    if (buffer.length > maxBytes) throw new Error("企微附件超过大小限制");
    return { data: buffer, filename };
  }

  /** 优先使用文件签名，避免企微省略文件名时把 PNG 当成 JPEG。 */
  async downloadImage(messageId: string, key: string): Promise<DownloadedImage> {
    const { data, filename } = await this.downloadAttachment(messageId, key, 8_000_000);
    const extension = filename?.toLowerCase().split(".").pop();
    const mimeType = detectImageMimeType(data) ?? (extension === "png" || extension === "webp" ? "image/" + extension : "image/jpeg");
    return { data, mimeType };
  }

  /** 企微专属工具只负责主动发送，定时任务由调度器投递。 */
  createTools({ source, interactive }: ChannelToolContext) {
    return interactive ? createWecomTools(this, source) : [];
  }

  /** 企微模板卡片主动投递到会话 ID。 */
  async sendSelection({ chatId }: MessageSource, selection: SelectionCard) {
    return this.ws.sendMessage(chatId, {
      msgtype: "template_card",
      template_card: {
        card_type: TemplateCardType.ButtonInteraction,
        task_id: selection.id,
        main_title: { title: "请选择一项" },
        sub_title_text: selection.question,
        button_list: selection.options.map(({ label, token }) => ({ text: label, key: selectionKey(token) })),
      },
    });
  }

  /** 文件回复必须复用原消息的连接帧。 */
  async sendFile({ messageId }: MessageSource, kind: "file" | "image", name: string, data: Buffer) {
    const headers = this.frameByMsgid.get(messageId);
    if (!headers) throw new Error("企微回复上下文不可用");
    const upload = await this.ws.uploadMedia(data, { type: kind, filename: name });
    if (this.frameByMsgid.get(messageId) !== headers) throw new Error("企微回复上下文已失效");
    return this.ws.replyMedia({ headers }, kind, upload.media_id);
  }

  /** 主动发送 Markdown 消息并提取回执标识。 */
  async send(chatId: string, message: OutboundMessage): Promise<SentMessage> {
    const result = await this.ws.sendMessage(chatId, {
      msgtype: "markdown",
      markdown: { content: formatWecomMarkdown(message.text) },
    });
    let msgId = `wecom_sent_${Date.now()}`;
    if (result?.body) {
      const body = result.body as Record<string, unknown>;
      if (typeof body.msgid === "string") msgId = body.msgid;
      else if (typeof body.msgid === "number") msgId = String(body.msgid);
    }
    return { messageId: msgId };
  }

  /** 将调度结果发送到任务创建时保存的会话。 */
  async sendScheduled(target: ScheduledDeliveryTarget, message: OutboundMessage): Promise<SentMessage> {
    if (target.channel !== this.platform || !botScopeKind(this.platform, this.botId, target.chatId, target.scope)) {
      throw new Error("企微定时任务目标与当前机器人不匹配");
    }
    return this.send(target.chatId, message);
  }
}
