import type { ChatMode } from "./types.js";
import type { IncomingMessage, FeishuMessage, BotAddedEvent } from "./types.js";
type UnknownRecord = Record<string, unknown>;
const record = (value: unknown): UnknownRecord => (value && typeof value === "object" ? value as UnknownRecord : {});
const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

const mentionOpenId = (value: unknown): string | undefined => {
  const mention = record(value);
  const id = mention.id;
  if (typeof id === "string") return id;
  return optionalString(record(id).open_id);
};

const postContent = (content: UnknownRecord): { text: string; imageKey?: string; imageKeys: string[] } => {
  // 富文本存在多语言和嵌套节点，这里递归提取文字，并按出现顺序保留图片。
  const localized = Object.values(content).find((value) => Array.isArray(record(value).content));
  const root = localized ? record(localized) : content;
  const texts: string[] = [];
  const imageKeys: string[] = [];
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
    } else if (item.tag === "img") {
      const key = optionalString(item.image_key);
      if (key) imageKeys.push(key);
    }
    Object.values(item).forEach(visit);
  };
  visit(root.content);
  return { text: texts.join("\n").trim(), imageKey: imageKeys[0], imageKeys };
};

const messageContent = (messageType: string, rawContent: unknown): Pick<FeishuMessage, "text" | "imageKey" | "attachmentKey" | "attachmentName"> => {
  let content: UnknownRecord;
  try {
    content = record(JSON.parse(String(rawContent ?? "{}")));
  } catch {
    return { text: `[无法解析的 ${messageType} 消息]` };
  }
  if (messageType === "post") return postContent(content);
  if (messageType === "text") return { text: optionalString(content.text)?.trim() ?? "" };
  if (messageType === "image") return { text: "[图片]", imageKey: optionalString(content.image_key) };
  if (messageType === "file") {
    const attachmentName = optionalString(content.file_name);
    return {
      text: `[文件：${attachmentName ?? "未命名"}]`,
      attachmentKey: optionalString(content.file_key),
      attachmentName,
    };
  }
  if (messageType === "audio") return { text: "[语音]" };
  if (messageType === "media") return { text: "[视频]" };
  if (messageType === "sticker") return { text: "[表情]" };
  return { text: `[${messageType} 消息]` };
};

/** 将飞书消息查询接口的松散响应收敛成内部统一消息结构。 */
export function normalizeFeishuMessage(raw: unknown): FeishuMessage {
  const item = record(raw);
  const messageId = optionalString(item.message_id);
  if (!messageId) throw new Error("飞书消息缺少 message_id");
  const messageType = optionalString(item.msg_type) ?? "unknown";
  const content = messageContent(messageType, record(item.body).content);
  const sender = record(item.sender);
  return {
    messageId,
    chatId: optionalString(item.chat_id),
    senderId: optionalString(sender.id),
    senderName: optionalString(sender.sender_name),
    senderType: optionalString(sender.sender_type),
    rootId: optionalString(item.root_id),
    parentId: optionalString(item.parent_id),
    threadId: optionalString(item.thread_id),
    createTime: optionalString(item.create_time),
    messageType,
    imageKey: content.imageKey,
    ...(messageType === "file" ? { attachmentKey: content.attachmentKey, attachmentName: content.attachmentName } : {}),
    deleted: item.deleted === true,
    text: content.text,
  };
}

/** 解析长连接消息事件，并根据机器人 Open ID 判断群消息是否明确 @ 当前机器人。 */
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
    imageKeys: post?.imageKeys,
    attachmentKey: optionalString(content.file_key),
    attachmentName: optionalString(content.file_name),
    addressed: chatType === "p2p" || !botOpenId || ownMention !== undefined,
    senderType: optionalString(record(event.sender).sender_type) ?? "unknown",
    text: text.trim(),
  };
}

/** 解析机器人进群事件，缺少幂等所需标识时直接拒绝。 */
export function normalizeBotAddedEvent(raw: unknown): BotAddedEvent {
  const envelope = record(raw);
  const event = record(envelope.event ?? envelope);
  const header = record(envelope.header);
  const eventId = optionalString(header.event_id) ?? optionalString(event.event_id);
  const chatId = optionalString(event.chat_id);
  if (!eventId || !chatId) throw new Error("机器人进群事件缺少 event_id/chat_id");
  return {
    eventId,
    chatId,
    createTime: optionalString(header.create_time) ?? optionalString(event.create_time),
  };
}

/** 按私聊、普通群或话题生成稳定的业务会话范围。 */
export function conversationScope(message: IncomingMessage, mode: ChatMode = "group"): string {
  if (message.chatType === "p2p") return `dm:${message.chatId}`;
  if (mode === "topic") {
    return `topic:${message.chatId}:${message.threadId ?? message.rootId ?? message.messageId}`;
  }
  return `group:${message.chatId}`;
}
