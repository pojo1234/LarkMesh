/** 定义渠道适配器的消息契约，共享资源格式识别和会话标识规则。 */

/** 渠道清单同时约束配置、路由和后台策略的可选值。 */
export const channels = ["feishu", "wecom", "dingtalk"] as const;
export type ChannelPlatform = typeof channels[number];

export const channelNames = { web: "Web Chat", feishu: "飞书", wecom: "企业微信", dingtalk: "钉钉" };

/** 企微回复流受时间限制，飞书支持向当前回合追加纯文本追问。 */
export const conversationPolicy = {
  web: { timeoutMs: 0, autoMemory: true, allowSteer: false },
  feishu: { timeoutMs: 0, autoMemory: true, allowSteer: true },
  wecom: { timeoutMs: 300_000, autoMemory: false, allowSteer: false },
  dingtalk: { timeoutMs: 0, autoMemory: true, allowSteer: false },
} as const;

/** 消息与定时回合共用的来源信息，不含正文和下载凭据。 */
export interface MessageSource {
  platform: ChannelPlatform | "web";
  messageId: string;
  chatId: string;
  chatType: string;
  scope: string;
  senderOpenId?: string;
  rootId?: string;
  threadId?: string;
  occurredAt?: string;
}

/** 判断准入时只需要渠道、会话与用户标识。 */
export type AccessSource = { platform: ChannelPlatform } & Pick<MessageSource, "chatId" | "senderOpenId">;

type OutboundKind = "answer" | "error" | "status" | "welcome";

export interface OutboundMessage {
  kind: OutboundKind;
  text: string;
  title?: string;
}

/** 飞书群模式：普通群共享会话，话题群按话题隔离。 */
export type ChatMode = "group" | "topic";

/** 富文本中与正文和内嵌图片并列的文件资源。 */
export interface MessageFile {
  key: string;
  name?: string;
}

export interface QuotedMessage {
  messageId?: string;
  text: string;
  imageKeys?: string[];
  attachment?: { key: string; name?: string; kind: "file" | "audio" };
}

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  senderOpenId: string;
  rootId?: string;
  parentId?: string;
  quote?: QuotedMessage;
  threadId?: string;
  createTime?: string;
  messageType: string;
  imageKeys?: string[];
  files?: MessageFile[];
  attachmentKey?: string;
  attachmentName?: string;
  transcript?: string;
  addressed: boolean;
  senderType: string;
  text: string;
}

export interface DownloadedImage {
  data: Buffer;
  mimeType: string;
}

export interface HistoryMessage {
  messageId: string;
  chatId?: string;
  threadId?: string;
  senderId?: string;
  senderName?: string;
  senderType?: string;
  parentId?: string;
  createTime?: string;
  messageType: string;
  attachmentKey?: string;
  attachmentName?: string;
  imageKeys?: string[];
  files?: MessageFile[];
  deleted: boolean;
  text: string;
}

export interface HistoryRequest {
  chatId: string;
  threadId?: string;
  beforeTime?: string;
  limit: number;
  pageToken?: string;
}

export interface HistoryPage {
  messages: HistoryMessage[];
  hasMore: boolean;
  pageToken?: string;
}

export interface BotAddedEvent {
  eventId: string;
  chatId: string;
}

/** 进群按事件去重，进入私聊按用户去重。 */
export type WelcomeEvent = BotAddedEvent | { chatId: string; senderOpenId: string };

/** 渠道负责解析 SDK 数据，服务只接收规范化后的事件。 */
export interface ChannelHandlers {
  onMessage(message: IncomingMessage): Promise<void>;
  onWelcome(event: WelcomeEvent): Promise<void>;
  onSelection(userId: string, token: string): "selected" | "unavailable" | "forbidden";
}

export interface SentMessage {
  messageId: string;
  messageIds?: string[];
  rootId?: string;
  threadId?: string;
}

/** 消息编排只依赖此接口，平台特有能力按需实现。 */
export interface Channel {
  readonly platform: ChannelPlatform;
  /** 多机器人渠道用于隔离事件与会话，飞书沿用无前缀的历史键。 */
  readonly botId?: string;
  /** 针对指定的入站消息发送最终答复。使用流式回复的渠道在此结束回复流。 */
  reply(messageId: string, message: OutboundMessage): Promise<void>;
  /** 向指定会话主动发送消息，返回平台生成的消息标识，供后续定位消息或话题。 */
  send?(chatId: string, message: OutboundMessage): Promise<SentMessage>;
  /** 给原消息添加表情以标记处理状态。平台提供表情记录 ID 时返回该 ID，供后续移除。 */
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  /** 用添加表情时返回的 reactionId 移除原消息上的对应表情。 */
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  /** 查询群聊是普通群还是话题群，用于决定按群还是按话题隔离会话。 */
  getChatMode?(chatId: string): Promise<ChatMode>;
  /** 按消息 ID 读取一条历史消息，用于追溯引用链。未找到时返回 undefined。 */
  getMessage?(messageId: string): Promise<HistoryMessage | undefined>;
  /** 按会话、话题和时间范围读取一页历史消息，使用返回的 pageToken 继续翻页。 */
  listHistory?(request: HistoryRequest): Promise<HistoryPage>;
  /** 按渠道提供的资源键下载消息中的文件或音频，返回二进制内容和可选的文件名。 */
  downloadAttachment?(messageId: string, key: string): Promise<{ data: Buffer; filename?: string }>;
  /** 下载消息中的图片，返回图片字节和识别出的 MIME 类型。 */
  downloadImage?(messageId: string, imageKey: string): Promise<DownloadedImage>;
  /** 将最终文本写入已有回复卡片，并通知平台结束卡片的流式更新。 */
  finalizeReplyCard?(cardId: string, text: string): Promise<void>;
  /** 判断最终正文能否在客户端卡片中完整显示。 */
  fitsReplyCard?(text: string): boolean;
  /** 首次调用时回复原消息并返回卡片 ID，后续传入 cardId 更新同一卡片。inThread 指示是否在话题内回复。 */
  updateReplyCard?(messageId: string, text: string, cardId?: string, inThread?: boolean): Promise<string>;
  /** 向原消息的回复流推送处理中状态或阶段性内容，保持流开启，等待 reply 发送最终答复。 */
  updateProgress?(messageId: string, text: string): Promise<void>;
}

/** 逐块限制下载大小。超限时退出迭代，触发 Node 流销毁或 Web 流取消。 */
export async function readLimitedStream(stream: AsyncIterable<Uint8Array>, maxBytes: number, error = `文件超过 ${maxBytes} 字节限制`) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(error);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

/** 使用文件签名识别允许的图片格式，不信任远端 Content-Type。 */
export const detectImageMimeType = (data: Buffer): string | undefined => {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  return undefined;
};

/** 企微使用 single，飞书和钉钉使用 p2p。 */
export function chatKind(chatType: string) {
  return chatType === "single" || chatType === "p2p" ? "dm" : "group";
}

/** 沿用飞书无前缀键和多机器人键，避免丢失历史绑定。 */
export function scopeKey(platform: ChannelPlatform, botId: string, kind: "dm" | "group", chatId: string) {
  const prefix = platform === "feishu" ? "" : `${platform}:${botId}:`;
  return `${prefix}${kind}:${chatId}`;
}

/** 校验企微和钉钉的完整投递范围，聊天 ID 可能包含冒号，不能直接拆分。 */
export function botScopeKind(platform: "wecom" | "dingtalk", botId: string, chatId: string, scope: string) {
  if (scope === scopeKey(platform, botId, "dm", chatId)) return "dm";
  if (scope === scopeKey(platform, botId, "group", chatId)) return "group";
}

/** 只解析固定前缀，保留聊天 ID 和话题 ID 中的冒号。 */
export function scopeKind(scope: string): "dm" | "topic" | "group" {
  if (scope.startsWith("topic:")) return "topic";
  return /^(?:(?:wecom|dingtalk):[^:]*:)?dm:/.test(scope) ? "dm" : "group";
}

/** 话题群按线程、根消息、首条消息的顺序选取标识。 */
export function topicId(message: SentMessage) {
  return message.threadId ?? message.rootId ?? message.messageId;
}

/** 只有话题群需要按线程隔离。 */
export function conversationScope(message: IncomingMessage, mode: ChatMode = "group", platform: ChannelPlatform = "feishu", botId = "") {
  const kind = chatKind(message.chatType);
  if (kind === "group" && mode === "topic") return `topic:${message.chatId}:${topicId(message)}`;
  return scopeKey(platform, botId, kind, message.chatId);
}
