import * as Lark from "@larksuiteoapi/node-sdk";
import type { Config } from "./config.js";

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  senderOpenId: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  createTime?: string;
  messageType: string;
  imageKey?: string;
  addressed: boolean;
  senderType: string;
  text: string;
}

export interface DownloadedImage {
  type: "image";
  data: string;
  mimeType: string;
}

type UnknownRecord = Record<string, unknown>;

const record = (value: unknown): UnknownRecord => (value && typeof value === "object" ? value as UnknownRecord : {});
const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

const mentionOpenId = (value: unknown): string | undefined => {
  const mention = record(value);
  const id = mention.id;
  if (typeof id === "string") return id;
  return optionalString(record(id).open_id);
};

const postContent = (content: UnknownRecord): { text: string; imageKey?: string } => {
  const localized = Object.values(content).find((value) => Array.isArray(record(value).content));
  const root = localized ? record(localized) : content;
  const texts: string[] = [];
  let imageKey: string | undefined;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const item = record(value);
    if (item.tag === "text") {
      const text = optionalString(item.text);
      if (text) texts.push(text);
    } else if (item.tag === "img" && !imageKey) {
      imageKey = optionalString(item.image_key);
    }
    Object.values(item).forEach(visit);
  };
  visit(root.content);
  return { text: texts.join("\n").trim(), imageKey };
};

export function normalizeFeishuEvent(raw: unknown, botOpenId?: string): IncomingMessage {
  const envelope = record(raw);
  const event = record(envelope.event ?? envelope);
  const message = record(event.message);
  const sender = record(record(event.sender).sender_id);
  const messageId = optionalString(message.message_id);
  const chatId = optionalString(message.chat_id);
  const senderOpenId = optionalString(sender.open_id);
  if (!messageId || !chatId || !senderOpenId) throw new Error("飞书事件缺少 message_id/chat_id/sender.open_id");

  let content: UnknownRecord;
  try {
    content = record(JSON.parse(String(message.content ?? "{}")));
  } catch {
    throw new Error("飞书消息 content 不是有效 JSON");
  }

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const ownMention = botOpenId
    ? mentions.map(record).find((mention) => mentionOpenId(mention) === botOpenId)
    : undefined;
  const chatType = optionalString(message.chat_type) ?? "unknown";
  const messageType = optionalString(message.message_type) ?? "text";
  const post = messageType === "post" ? postContent(content) : undefined;
  let text = post?.text ?? optionalString(content.text) ?? "";
  const mentionKey = optionalString(ownMention?.key);
  if (mentionKey) text = text.replace(mentionKey, "");

  return {
    messageId,
    chatId,
    senderOpenId,
    chatType,
    rootId: optionalString(message.root_id),
    parentId: optionalString(message.parent_id),
    threadId: optionalString(message.thread_id),
    createTime: optionalString(message.create_time),
    messageType,
    imageKey: post?.imageKey ?? optionalString(content.image_key),
    addressed: chatType === "p2p" || !botOpenId || ownMention !== undefined,
    senderType: optionalString(record(event.sender).sender_type) ?? "unknown",
    text: text.trim(),
  };
}

export function conversationScope(message: IncomingMessage): string {
  if (message.chatType === "p2p") return `dm:${message.chatId}`;
  if (message.threadId) return `topic:${message.chatId}:${message.threadId}`;
  return `group:${message.chatId}`;
}

export class FeishuGateway {
  private readonly client?: Lark.Client;
  private ws?: Lark.WSClient;

  constructor(private readonly config: Config["feishu"]) {
    if (config.enabled) this.client = new Lark.Client({ appId: config.appId!, appSecret: config.appSecret! });
  }

  start(onMessage: (raw: unknown) => Promise<void>): void {
    if (!this.config.enabled) return;
    this.ws = new Lark.WSClient({
      appId: this.config.appId!,
      appSecret: this.config.appSecret!,
      loggerLevel: Lark.LoggerLevel.info,
    });
    void this.ws.start({
      eventDispatcher: new Lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data) => {
          // shortcut: 长连接需 3 秒内确认，失败靠日志与人工重放；接任务队列后再做可靠重试。
          void onMessage(data).catch((error) => console.error("feishu message failed", error));
        },
      }),
    });
  }

  async reply(messageId: string, text: string): Promise<void> {
    if (!this.client) {
      console.info("feishu disabled; reply", { messageId, text });
      return;
    }
    for (const chunk of splitText(text, 4_000)) {
      const response = await this.client.im.v1.message.reply({
        path: { message_id: messageId },
        data: { content: JSON.stringify({ text: chunk }), msg_type: "text" },
      });
      if (response.code !== 0) {
        throw new Error(`飞书回复失败: ${response.code} ${response.msg ?? ""}`);
      }
    }
  }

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

const splitText = (value: string, maxCharacters: number): string[] => {
  const characters = Array.from(value || "（模型未返回文本）");
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += maxCharacters) {
    chunks.push(characters.slice(index, index + maxCharacters).join(""));
  }
  return chunks;
};

export const detectImageMimeType = (data: Buffer): string | undefined => {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  return undefined;
};
