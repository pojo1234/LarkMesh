/** 飞书群模式：普通群共享会话，话题群按话题隔离。 */
export type ChatMode = "group" | "topic";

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
  imageKey?: string;
  imageKeys?: string[];
  attachmentKey?: string;
  attachmentName?: string;
  transcript?: string;
  imageUrl?: string;
  imageAesKey?: string;
  addressed: boolean;
  senderType: string;
  text: string;
}

export interface DownloadedImage {
  type: "image";
  data: string;
  mimeType: string;
}

export interface FeishuMessage {
  messageId: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
  senderType?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  createTime?: string;
  messageType: string;
  attachmentKey?: string;
  attachmentName?: string;
  imageKey?: string;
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
  messages: FeishuMessage[];
  hasMore: boolean;
  pageToken?: string;
}

export interface BotAddedEvent {
  eventId: string;
  chatId: string;
  createTime?: string;
}

export interface SentMessage {
  messageId: string;
  rootId?: string;
  threadId?: string;
}

export interface FeishuUser {
  openId: string;
  name: string;
}

export interface FeishuHandlers {
  onSelection?(userId: string, token: string): "selected" | "unavailable" | "forbidden";
  onBotAdded(raw: unknown): Promise<void>;
  onMessage(raw: unknown): Promise<void>;
}
