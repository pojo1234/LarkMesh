import type { IncomingMessage, QuotedMessage } from "../feishu/types.js";

export interface DingtalkTarget {
  id: string;
  kind: "group" | "dm";
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const messageTypes = new Map([
  ["text", "text"], ["richText", "post"], ["picture", "image"],
  ["file", "file"], ["audio", "audio"], ["video", "media"],
]);

/** 富文本按原顺序保留图片和文本；钉钉引用的 content 也可能是 JSON 字符串。 */
function richContent(content: Record<string, unknown>) {
  const entries = Array.isArray(content.richText) ? content.richText.map(object) : [];
  const text = entries.map((item) => string(item.text) ?? "").join("");
  const imageKeys = entries.flatMap((item) => {
    const key = string(item.pictureDownloadCode) ?? string(item.downloadCode);
    return key ? [key] : [];
  });
  return { text, imageKeys };
}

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
  const rich = richContent(content);
  const key = string(content.downloadCode) ?? string(content.pictureDownloadCode);
  const imageKeys = type === "picture" && key ? [key] : rich.imageKeys;
  const attachment = key && (type === "file" || (type === "audio" && !string(content.recognition)?.trim()))
    ? { kind: type, key, name: string(content.fileName) } as const : undefined;
  const text = type === "richText" ? rich.text
    : string(content.recognition) ?? string(object(content.text).content) ?? string(content.content) ?? rawContent ?? "";
  return {
    messageId: string(data.msgId),
    text: text.trim() || (imageKeys.length || attachment ? "" : `[无法读取此引用消息的内容：${type}]`),
    imageKeys: imageKeys.length ? imageKeys : undefined,
    attachment,
  };
}

export function dingtalkScope(robotCode: string, target: DingtalkTarget): string {
  return `dingtalk:${robotCode}:${target.kind}:${target.id}`;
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
  const downloadCode = string(content.downloadCode) ?? string(content.pictureDownloadCode);
  const rich = richContent(content);
  const imageKeys = type === "picture" && downloadCode ? [downloadCode] : rich.imageKeys;
  const textContent = object(data.text);
  const text = type === "richText" ? rich.text : string(textContent.content) ?? "";
  const quote = normalizeQuote(textContent.repliedMsg ?? data.repliedMsg);
  const transcript = type === "audio" ? string(content.recognition)?.trim() : undefined;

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
    imageKey: imageKeys[0],
    imageKeys: imageKeys.length ? imageKeys : undefined,
    attachmentKey: type === "file" || type === "audio" ? downloadCode : undefined,
    attachmentName: string(content.fileName),
    transcript,
  };
}
