/** 标准化企业微信回调，将媒体、引用和会话身份转换成公共消息字段。 */
import type { BaseMessage, QuoteContent } from "@wecom/aibot-node-sdk";
import type { IncomingMessage } from "../channel.js";

type Media = { url?: string; aeskey?: string };

/** 下载凭据只在企微适配器内部编解码，公共消息只传资源键。 */
function mediaKey(media?: Media) {
  return media?.url ? JSON.stringify({ url: media.url, aesKey: media.aeskey }) : undefined;
}

/** 将企微 SDK 回调消息转换为内部统一 IncomingMessage。 */
export function normalizeWecomMessage(body: BaseMessage): IncomingMessage {
  const msgid = body.msgid;
  if (!msgid) throw new Error("企微消息缺少 msgid");
  const chattype = body.chattype ?? "single";
  const chatId = chattype === "single" ? body.from.userid : (body.chatid ?? body.from.userid);
  const { text, imageKeys } = parseContent(body);
  const quote = body.quote;
  const quotedFile = mediaKey(quote?.file);

  return {
    messageId: msgid,
    chatId,
    chatType: chattype,
    senderOpenId: body.from.userid,
    messageType: mapMessageType(body.msgtype),
    imageKeys,
    attachmentKey: mediaKey(body.file),
    transcript: body.voice?.content?.trim(),
    quote: quote ? {
      ...parseContent(quote, true),
      attachment: quotedFile ? { kind: "file", key: quotedFile } : undefined,
    } : undefined,
    addressed: true,
    senderType: "user",
    text: chattype === "group" ? text.replace(/^@\S+\s+(?=\/)/, "") : text,
    createTime: body.create_time ? String(body.create_time) : undefined,
  };
}

const placeholders: Record<string, string> = {
  image: "[图片]", voice: "[语音]", file: "[文件]", video: "[视频]",
};

/** 文本和图片按出现顺序提取，引用中的媒体由上下文层补充下载结果。 */
function parseContent(content: Omit<QuoteContent, "msgtype"> & { msgtype: string }, quoted = false) {
  const texts: string[] = [];
  const imageKeys: string[] = [];
  const items = content.msgtype === "mixed" ? content.mixed?.msg_item ?? [] : [content];
  for (const item of items) {
    if (item.msgtype === "text" && item.text?.content) texts.push(item.text.content.trim());
    const key = item.msgtype === "image" && mediaKey(item.image);
    if (key) imageKeys.push(key);
    if (!quoted && Object.hasOwn(placeholders, item.msgtype)) texts.push(placeholders[item.msgtype]!);
  }
  return {
    text: texts.join("\n").trim() || (quoted ? content.voice?.content ?? "" : ""),
    imageKeys: imageKeys.length ? imageKeys : undefined,
  };
}

/** 企微消息类型到内部 messageType 的映射。 */
function mapMessageType(msgtype: string): string {
  if (msgtype === "mixed") return "post";
  if (msgtype === "voice") return "audio";
  if (msgtype === "video") return "media";
  return msgtype;
}
