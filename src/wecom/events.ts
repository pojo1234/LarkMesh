import type {
  BaseMessage,
  MixedMessage,
  QuoteContent,
  TextMessage,
} from "@wecom/aibot-node-sdk";
import type { IncomingMessage } from "../feishu/types.js";

/** 将企微 SDK 回调消息转换为内部统一 IncomingMessage。 */
export function normalizeWecomMessage(
  body: BaseMessage,
  botId: string,
): IncomingMessage {
  const msgid = body.msgid;
  if (!msgid) throw new Error("企微消息缺少 msgid");
  const chattype = body.chattype ?? "single";
  const chatId = chattype === "single" ? body.from.userid : (body.chatid ?? body.from.userid);
  const rawText = extractText(body);
  const text = chattype === "group" ? rawText.replace(/^@\S+\s+(?=\/)/, "") : rawText;
  const quote = body.quote;
  const images = quote?.image ? [quote.image] : quote?.mixed?.msg_item.map(item => item.image) ?? [];
  const messageType = mapMessageType(body.msgtype);
  const image = extractImage(body);
  const media = body as BaseMessage & { file?: { url?: string; aeskey?: string }; voice?: { content?: string } };
  const imageKeys = body.msgtype === "mixed"
    ? (body as MixedMessage).mixed?.msg_item.flatMap((item) =>
        item.msgtype === "image" && item.image?.url
          ? [JSON.stringify({ url: item.image.url, aesKey: item.image.aeskey })]
          : [])
    : undefined;

  return {
    messageId: msgid,
    chatId,
    chatType: chattype,
    senderOpenId: body.from.userid,
    messageType,
    ...image,
    imageKeys,
    attachmentKey: media.file?.url ? JSON.stringify({ url: media.file.url, aesKey: media.file.aeskey }) : undefined,
    transcript: media.voice?.content?.trim(),
    ...(image.imageUrl ? { imageKey: JSON.stringify({ url: image.imageUrl, aesKey: image.imageAesKey }) } : {}),
    quote: quote ? {
      text: extractQuote(quote) ?? quote.voice?.content ?? "",
      imageKeys: images.flatMap(item => item?.url ? [JSON.stringify({ url: item.url, aesKey: item.aeskey })] : []),
      attachment: quote.file?.url ? {
        kind: "file", key: JSON.stringify({ url: quote.file.url, aesKey: quote.file.aeskey }),
      } : undefined,
    } : undefined,
    addressed: true,
    senderType: "user",
    text,
    createTime: body.create_time ? String(body.create_time) : undefined,
  };
}

/** 保留消息文本及图文混排中的媒体位置。 */
function extractText(body: BaseMessage): string {
  if (body.msgtype === "text") {
    const textMsg = body as unknown as TextMessage;
    return textMsg.text?.content?.trim() ?? "";
  }
  if (body.msgtype === "mixed") {
    const mixed = body as unknown as MixedMessage;
    const texts: string[] = [];
    for (const rawItem of mixed.mixed?.msg_item ?? []) {
      const item = rawItem as unknown as { msgtype: string; text?: { content?: string } };
      if (item.msgtype === "text" && item.text?.content) {
        texts.push(item.text.content.trim());
      } else if (item.msgtype === "image") {
        texts.push("[图片]");
      } else if (item.msgtype === "voice") {
        texts.push("[语音]");
      } else if (item.msgtype === "file") {
        texts.push("[文件]");
      } else if (item.msgtype === "video") {
        texts.push("[视频]");
      }
    }
    return texts.join("\n").trim();
  }
  if (body.msgtype === "image") return "[图片]";
  if (body.msgtype === "voice") return "[语音]";
  if (body.msgtype === "file") return "[文件]";
  if (body.msgtype === "video") return "[视频]";
  return "";
}

function extractImage(body: BaseMessage): { imageUrl?: string; imageAesKey?: string } {
  if (body.msgtype === "image") {
    const image = (body as unknown as { image?: { url?: string; aeskey?: string } }).image;
    return {
      ...(image?.url ? { imageUrl: image.url } : {}),
      ...(image?.aeskey ? { imageAesKey: image.aeskey } : {}),
    };
  }
  if (body.msgtype === "mixed") {
    const mixed = (body as unknown as MixedMessage).mixed;
    const image = mixed?.msg_item.find((item) => item.msgtype === "image")?.image;
    return {
      ...(image?.url ? { imageUrl: image.url } : {}),
      ...(image?.aeskey ? { imageAesKey: image.aeskey } : {}),
    };
  }
  return {};
}

/** 提取引用文本，仅处理单层文本引用。 */
export function extractQuote(quote?: QuoteContent): string | undefined {
  if (!quote) return undefined;
  if (quote.msgtype === "text" && quote.text?.content) {
    return quote.text.content.trim();
  }
  if (quote.msgtype === "mixed") {
    const texts: string[] = [];
    for (const item of quote.mixed?.msg_item ?? []) {
      if (item.msgtype === "text" && item.text?.content) {
        texts.push(item.text.content.trim());
      }
    }
    return texts.join("\n").trim() || undefined;
  }
  return undefined;
}

/** 按 botId 和会话类型生成稳定的业务 scope。 */
/** Scope 同时包含机器人和会话类型，避免不同 bot 的私聊或群聊绑定串线。 */
export function wecomConversationScope(
  botId: string,
  chatType: "single" | "group",
  chatId: string,
): string {
  if (chatType === "single") return `wecom:${botId}:dm:${chatId}`;
  return `wecom:${botId}:group:${chatId}`;
}

/** 生成企微去重键。 */
export function wecomClaimKey(botId: string, msgid: string): string {
  return `wecom:${botId}:${msgid}`;
}

/** 生成企微进会话去重键。 */
export function wecomEnterChatClaimKey(botId: string, chatId: string, userid: string): string {
  return `wecom:${botId}:enter:${chatId}:${userid}`;
}

/** 企微消息类型到内部 messageType 的映射。 */
function mapMessageType(msgtype: string): string {
  if (msgtype === "text") return "text";
  if (msgtype === "mixed") return "post";
  if (msgtype === "image") return "image";
  if (msgtype === "voice") return "audio";
  if (msgtype === "file") return "file";
  if (msgtype === "video") return "media";
  return msgtype;
}