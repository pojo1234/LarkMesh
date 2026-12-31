/** 解析飞书回调及历史消息，识别群聊提及和富文本资源。 */
import type { IncomingMessage, HistoryMessage, BotAddedEvent, MessageFile } from "../channel.js";
type UnknownRecord = Record<string, unknown>;
/** 安全读取飞书回调及 SDK 返回的对象。 */
export const record = (value: unknown): UnknownRecord => (value && typeof value === "object" ? value as UnknownRecord : {});
/** 将空字符串或非字符串视为缺失字段。 */
export const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

/** 兼容新旧单选卡片及飞书 SDK 的两种事件包装。 */
export function parseFeishuSelection(data: unknown) {
  const event = record(record(data).event ?? data);
  const userId = optionalString(record(event.operator).open_id);
  const value = record(record(event.action).value);
  const token = optionalString(value.dofinch_selection ?? value.larkmesh_selection);
  if (userId && token) return { userId, token };
}

/** 兼容字符串和对象两种提及标识。 */
const mentionOpenId = (value: unknown): string | undefined => {
  const mention = record(value);
  const id = mention.id;
  if (typeof id === "string") return id;
  return optionalString(record(id).open_id);
};

/** 客户端“本地文件”附加的 PNG 也使用 file_key，不能按内嵌图片下载。 */
function postFiles(raw: unknown): MessageFile[] | undefined {
  if (!Array.isArray(raw)) return;
  const files = new Map<string, MessageFile>();
  for (const value of raw) {
    const file = record(value);
    const key = optionalString(file.file_key);
    if (!key || file.is_folder === true || files.has(key)) continue;
    files.set(key, { key, name: optionalString(file.file_name) });
  }
  return files.size ? [...files.values()] : undefined;
}

/** 按富文本节点顺序提取正文与图片资源键。 */
const postContent = (content: UnknownRecord) => {
  // 富文本存在多语言和嵌套节点，这里递归提取文字，并按出现顺序保留图片。
  const localized = Object.values(content).find((value) => Array.isArray(record(value).content));
  const root = localized ? record(localized) : content;
  const texts: string[] = [];
  const imageKeys: string[] = [];
  /** 按节点顺序遍历嵌套段落。 */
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
  return { text: texts.join("\n").trim(), imageKeys, files: postFiles(root.files ?? content.files) };
};

/** 实时回调和历史消息共用正文与资源解析，历史读取允许跳过损坏的内容。 */
function parseContent(type: string, raw: unknown) {
  let content: UnknownRecord;
  try {
    content = record(JSON.parse(String(raw ?? "{}")));
  } catch {
    return undefined;
  }
  const post = type === "post" ? postContent(content) : undefined;
  const image = optionalString(content.image_key);
  return {
    text: post?.text ?? optionalString(content.text) ?? "",
    files: post?.files,
    imageKeys: post?.imageKeys.length ? post.imageKeys : image ? [image] : undefined,
    attachmentKey: optionalString(content.file_key),
    attachmentName: optionalString(content.file_name),
  };
}

/** 历史消息用占位文字表示非文本资源，实时输入保留原始正文。 */
function historyText(type: string, content: ReturnType<typeof parseContent>): string {
  if (!content) return `[无法解析的 ${type} 消息]`;
  switch (type) {
    case "post": return [
      content.text.trim(), ...(content.files ?? []).map(file => `[文件：${file.name ?? "未命名"}]`),
    ].filter(Boolean).join("\n");
    case "text": return content.text.trim();
    case "image": return "[图片]";
    case "file": return `[文件：${content.attachmentName ?? "未命名"}]`;
    case "audio": return "[语音]";
    case "media": return "[视频]";
    case "sticker": return "[表情]";
    default: return `[${type} 消息]`;
  }
}

/** 将飞书消息查询接口的松散响应收敛成内部统一消息结构。 */
export function normalizeFeishuMessage(raw: unknown): HistoryMessage {
  const item = record(raw);
  const messageId = optionalString(item.message_id);
  if (!messageId) throw new Error("飞书消息缺少 message_id");
  const messageType = optionalString(item.msg_type) ?? "unknown";
  const content = parseContent(messageType, record(item.body).content);
  const sender = record(item.sender);
  return {
    messageId,
    chatId: optionalString(item.chat_id),
    ...(item.thread_id ? { threadId: optionalString(item.thread_id) } : {}),
    senderId: optionalString(sender.id),
    senderName: optionalString(sender.sender_name),
    senderType: optionalString(sender.sender_type),
    parentId: optionalString(item.parent_id),
    createTime: optionalString(item.create_time),
    messageType,
    imageKeys: content?.imageKeys,
    ...(content?.files ? { files: content.files } : {}),
    ...(messageType === "file" ? { attachmentKey: content?.attachmentKey, attachmentName: content?.attachmentName } : {}),
    deleted: item.deleted === true,
    text: historyText(messageType, content),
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

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const ownMention = botOpenId
    ? mentions.map(record).find((mention) => mentionOpenId(mention) === botOpenId)
    : undefined;
  const chatType = optionalString(message.chat_type) ?? "unknown";
  const messageType = optionalString(message.message_type) ?? "text";
  const content = parseContent(messageType, message.content);
  if (!content) throw new Error("飞书消息 content 不是有效 JSON");
  let text = content.text;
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
    ...content,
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
  return { eventId, chatId };
}
