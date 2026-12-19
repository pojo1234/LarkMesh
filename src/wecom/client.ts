import { createHash } from "node:crypto";
import {
  WSClient,
  TemplateCardType,
  type WsFrame,
  type EventMessageWith,
  type EnterChatEvent,
} from "@wecom/aibot-node-sdk";
import type { SelectionCard } from "../interaction/selection.js";
import type { OutboundMessage } from "../feishu/cards.js";
import type { DownloadedImage, SentMessage } from "../feishu/types.js";
import type { ScheduledDeliveryTarget } from "../scheduled/types.js";
import type { WecomConfig } from "./types.js";
import { normalizeWecomMessage } from "./events.js";
import type { IncomingMessage } from "../feishu/types.js";

const MAX_STREAM_BYTES = 20_480;

const generateStreamId = (messageId: string): string =>
  `sid_${createHash("sha256").update(messageId).digest("hex").slice(0, 24)}`;

/** 截断前预留后缀字节，并避免从 UTF-8 连续字节中间切断。 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const suffix = `\n\n---\n⚠️ 回复已超过 ${maxBytes} 字节上限，内容已截断`;
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");
  const buffer = Buffer.from(text, "utf-8");
  if (buffer.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes - suffixBytes);
  while (end > 0 && (buffer[end - 1]! & 0xc0) === 0x80) end--;
  return `${buffer.subarray(0, end).toString("utf-8")}${suffix}`;
}

function formatWecomMarkdown(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export interface WecomHandlers {
  onSelection?(userId: string, token: string): "selected" | "unavailable" | "forbidden";
  onMessage(message: IncomingMessage, frameHeaders: WsFrame["headers"]): Promise<void>;
  onEnterChat(chatid: string, fromUserid: string, frameHeaders: WsFrame["headers"]): Promise<void>;
}

export class WecomGateway {
  readonly platform = "wecom" as const;
  readonly supportsReaction = false;
  readonly supportsThread = false;
  readonly supportsHistory = false;
  readonly supportsImageInGroup = false;

  private readonly ws: WSClient;
  private readonly config: WecomConfig;
  private readonly frameByMsgid = new Map<string, WsFrame["headers"]>();
  private _authenticated = false;
  private _connected = false;

  get isAuthenticated(): boolean {
    return this._authenticated;
  }

  get isConnected(): boolean {
    return this._authenticated && this._connected;
  }

  constructor(config: WecomConfig, private readonly agentName = "LarkMesh") {
    if (!config.enabled) throw new Error("WECOM_ENABLED=false 时不应创建 WecomGateway");
    this.config = config;
    this.ws = new WSClient({
      botId: config.botId!,
      secret: config.secret!,
      heartbeatInterval: 30_000,
      maxReconnectAttempts: 20,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
  }

  /** 启动企微长连接；消息帧和进会话帧统一保存 headers，流回复时复用原回调上下文。 */
  start(handlers: WecomHandlers): void {
    if (this._connected) return;

    this.ws.on("authenticated", () => {
      this._authenticated = true;
      console.info("wecom_authenticated", { botId: this.config.botId });
    });

    this.ws.on("disconnected", (reason: string) => {
      this._authenticated = false;
      console.warn("wecom_disconnected", { reason, botId: this.config.botId });
    });

    this.ws.on("reconnecting", (attempt: number) => {
      console.info("wecom_reconnecting", { attempt, botId: this.config.botId });
    });

    this.ws.on("error", (error: Error) => {
      console.error("wecom_error", { message: error.message, botId: this.config.botId });
    });

    const botId = this.config.botId!;
    const msgTypes = ["text", "mixed", "image", "voice", "file", "video"] as const;
    for (const type of msgTypes) {
      this.ws.on(`message.${type}` as any, async (frame: WsFrame) => {
        const body = frame.body;
        if (!body) return;
        const msg = normalizeWecomMessage(body, botId);
        this.frameByMsgid.set(msg.messageId, frame.headers);
        // 单条企微消息异常不得冒泡到 WebSocket 事件循环并终止进程。
        await handlers.onMessage(msg, frame.headers).catch((error) => {
          console.error("wecom_message_failed", { messageId: msg.messageId, error });
        });
        setTimeout(() => this.frameByMsgid.delete(msg.messageId), 600_000).unref();
      });
    }

    this.ws.on("event.enter_chat", async (frame: WsFrame<EventMessageWith<EnterChatEvent>>) => {
      const body = frame.body;
      if (!body?.chatid || !body?.from?.userid) return;
      this.frameByMsgid.set(body.msgid, frame.headers);
      setTimeout(() => this.frameByMsgid.delete(body.msgid), 600_000).unref();
      // 进会话异常只记录和释放业务 Claim，不应让企微长连接进程退出。
      await handlers.onEnterChat(body.chatid, body.from.userid, frame.headers).catch((error) => {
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
      if (!token?.startsWith("lmsel:") || !body?.from.userid) return;
      const selectionToken = token.slice("lmsel:".length);
      if (detail.task_id && detail.task_id !== selectionToken.split(":", 1)[0]) return;
      const status = handlers.onSelection?.(body.from.userid, selectionToken);
      if (status !== "selected") return;
      void this.ws.updateTemplateCard({ headers: frame.headers }, {
        card_type: TemplateCardType.TextNotice,
        task_id: selectionToken.split(":", 1)[0],
        main_title: { title: "已收到选择" },
        card_action: { type: 0 },
      }).catch((error) => console.warn("wecom_selection_card_update_failed", error));
    });

    this.ws.connect();
    this._connected = true;
    console.info("wecom_started", { botId });
  }

  stop(): void {
    this._connected = false;
    this._authenticated = false;
    this.ws.disconnect();
    this.frameByMsgid.clear();
  }

  /** 发送处理中首帧；streamId由messageId确定，使后续终态回复可稳定合并。 */
  async indicateProcessing(messageId: string): Promise<{ streamId: string } | undefined> {
    const streamId = generateStreamId(messageId);
    const headers = this.frameByMsgid.get(messageId);
    if (!headers) return undefined;
    try {
      await this.ws.replyStream({ headers }, streamId, "正在处理...", false);
      return { streamId };
    } catch (error) {
      console.warn("wecom_indicate_processing_failed", { messageId, error });
      return undefined;
    }
  }

  /** 发送中间或终态流；终态内容统一截断并在 SDK限制内完成。 */
  async indicateStream(
    messageId: string,
    streamId: string,
    text: string,
    finish: boolean,
    _isError = false,
  ): Promise<void> {
    const headers = this.frameByMsgid.get(messageId);
    if (!headers) return;
    const truncated = truncateUtf8Bytes(text, MAX_STREAM_BYTES);
    try {
      await this.ws.replyStream({ headers }, streamId, truncated, finish);
    } catch (error) {
      console.error("wecom_stream_reply_failed", { messageId, error });
      throw error;
    }
  }

  /** 将通用消息回复适配为企微流终态，供普通命令和Agent结果共用。 */
  async reply(messageId: string, message: OutboundMessage): Promise<void> {
    const streamId = generateStreamId(messageId);
    await this.indicateStream(messageId, streamId, message.text, true);
  }

  /** 下载并解密企微图片，立即转换为临时视觉输入，不写入持久会话。 */
  async downloadAttachment(_messageId: string, key: string) {
    const { url, aesKey } = JSON.parse(key) as { url: string; aesKey?: string };
    const { buffer, filename } = await this.ws.downloadFile(url, aesKey);
    if (buffer.length > 10 * 1024 * 1024) throw new Error("企微附件超过 10 MB 限制");
    return { data: buffer, filename };
  }

  async downloadImage(_messageId: string, imageKey: string): Promise<DownloadedImage> {
    const decoded = JSON.parse(imageKey) as { url?: string; aesKey?: string };
    if (!decoded.url) throw new Error("企微图片资源缺少 url");
    const { buffer, filename } = await this.ws.downloadFile(decoded.url, decoded.aesKey);
    if (buffer.length > 8_000_000) throw new Error("企微图片超过 8MB 限制");
    return {
      type: "image",
      data: buffer.toString("base64"),
      mimeType: filename?.toLowerCase().endsWith(".png") ? "image/png"
        : filename?.toLowerCase().endsWith(".webp") ? "image/webp"
          : "image/jpeg",
    };
  }

  async publishSelection(chatId: string, selection: SelectionCard) {
    return this.ws.sendMessage(chatId, {
      msgtype: "template_card",
      template_card: {
        card_type: TemplateCardType.ButtonInteraction,
        task_id: selection.id,
        main_title: { title: "请选择一项" },
        sub_title_text: selection.question,
        button_list: selection.options.map(({ label, token }) => ({ text: label, key: `lmsel:${token}` })),
      },
    });
  }

  async replyAttachment(messageId: string, kind: "file" | "image", name: string, data: Buffer) {
    const headers = this.frameByMsgid.get(messageId);
    if (!headers) throw new Error("企微回复上下文不可用");
    const upload = await this.ws.uploadMedia(data, { type: kind, filename: name });
    return this.ws.replyMedia({ headers }, kind, upload.media_id);
  }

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

  async sendScheduled(target: ScheduledDeliveryTarget, message: OutboundMessage): Promise<SentMessage> {
    return this.send(target.chatId, message);
  }
}