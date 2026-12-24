/** 把钉钉消息、富文本和引用转换为与 SDK 无关的会话输入。 */
import { chatKind, type IncomingMessage, type QuotedMessage } from "../channel.js";

export interface DingtalkTarget {
  id: string;
  kind: "group" | "dm";
}

/** 将动态回调中的可选对象收窄为字段集合。 */
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
/** 只接受回调中的字符串字段。 */
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const messageTypes = new Map([
  ["text", "text"], ["richText", "post"], ["picture", "image"],
  ["file", "file"], ["audio", "audio"], ["video", "media"],
]);

/** 将同图的候选下载码封装成一个资源键。 */
function pictureKey(content: Record<string, unknown>): string | undefined {
  const primary = string(content.downloadCode);
  const alternate = string(content.pictureDownloadCode);
  return primary && alternate && primary !== alternate
    ? JSON.stringify([primary, alternate])
    : primary || alternate;
}

/** 兼容单个下载码并校验多码资源键。 */
export function pictureDownloadCodes(key: string): string[] {
  // 钉钉的原始下载码不是 JSON 数组，单一码仍按原样传递。
  if (!key.startsWith("[")) return [key];
  const codes: unknown = JSON.parse(key);
  if (!Array.isArray(codes) || codes.length !== 2 || !codes.every((code) => typeof code === "string" && code)) {
    throw new Error("钉钉图片下载凭证无效");
  }
  return codes;
}

/** 实时消息和引用快照共用富文本解析、图片候选码及附件信息。 */
function parseContent(type: string, content: Record<string, unknown>) {
  const image = type === "picture" ? pictureKey(content) : undefined;
  const entries = Array.isArray(content.richText) ? content.richText.map(object) : [];
  const text = entries.map((item) => string(item.text) ?? "").join("");
  const imageKeys = image ? [image] : entries.flatMap((item) => {
    const key = pictureKey(item);
    return key ? [key] : [];
  });
  return {
    richText: text,
    imageKeys: imageKeys.length ? imageKeys : undefined,
    downloadCode: string(content.downloadCode) ?? string(content.pictureDownloadCode),
    fileName: string(content.fileName),
    transcript: string(content.recognition)?.trim(),
  };
}

/** 兼容对象和 JSON 字符串形式的引用快照。 */
function normalizeQuote(raw: unknown): QuotedMessage | undefined {
  let data = object(raw);
  if (typeof raw === "string") {
    try { data = object(JSON.parse(raw)); } catch { return; }
  }
  const type = string(data.msgType) ?? string(data.msgtype);
  if (!type) return;
  let content = object(data.content);
  const rawContent = string(data.content);
  if (rawContent) {
    try { content = object(JSON.parse(rawContent)); } catch { content = { content: rawContent }; }
  }
  const { richText, imageKeys, downloadCode, fileName, transcript } = parseContent(type, content);
  const attachment = downloadCode && (type === "file" || (type === "audio" && !transcript))
    ? { kind: type, key: downloadCode, name: fileName } as const : undefined;
  const text = type === "richText" ? richText
    : transcript ?? string(object(content.text).content) ?? string(content.content) ?? rawContent ?? "";
  return {
    messageId: string(data.msgId),
    text: text.trim() || (imageKeys || attachment ? "" : `[无法读取此引用消息的内容：${type}]`),
    imageKeys,
    attachment,
  };
}

/** 根据消息来源生成钉钉机器人发送目标。 */
export function dingtalkTarget(source: { chatId: string; chatType: string }): DingtalkTarget {
  return { id: source.chatId, kind: chatKind(source.chatType) };
}

/** 钉钉单聊主动投递使用员工 ID，群聊使用 openConversationId。 */
export function normalizeDingtalkMessage(raw: unknown): IncomingMessage | undefined {
  const data = object(raw);
  const group = String(data.conversationType) === "2";
  if (!group && String(data.conversationType) !== "1") return;
  const messageId = string(data.msgId);
  const sender = string(data.senderStaffId);
  const chatId = group ? string(data.conversationId) : sender;
  if (!messageId || !sender || !chatId || data.isRobot === true) return;

  const mentions = Array.isArray(data.atUsers) ? data.atUsers : [];
  const botUserId = string(data.chatbotUserId);
  const addressed = !group || data.isInAtList === true
    || Boolean(botUserId && mentions.some((entry) => object(entry).dingtalkId === botUserId));
  const content = object(data.content);
  const type = string(data.msgtype) ?? "unknown";
  const { richText, imageKeys, downloadCode, fileName, transcript } = parseContent(type, content);
  const textContent = object(data.text);
  const text = type === "richText" ? richText : string(textContent.content) ?? "";
  const quote = normalizeQuote(textContent.repliedMsg ?? data.repliedMsg);

  return {
    messageId,
    chatId,
    chatType: group ? "group" : "p2p",
    senderOpenId: sender,
    senderType: "user",
    addressed,
    messageType: messageTypes.get(type) ?? "unknown",
    text: text.trim(),
    quote,
    createTime: typeof data.createAt === "number" && Number.isFinite(data.createAt) ? String(data.createAt) : undefined,
    imageKeys,
    attachmentKey: type === "file" || type === "audio" ? downloadCode : undefined,
    attachmentName: fileName,
    transcript: type === "audio" ? transcript : undefined,
  };
}
