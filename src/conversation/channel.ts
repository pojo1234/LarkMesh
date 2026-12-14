import type { OutboundMessage } from "../feishu/cards.js";
import type {
  DownloadedImage,
  FeishuMessage,
  HistoryPage,
  HistoryRequest,
  SentMessage,
} from "../feishu/types.js";
import type { ChatMode } from "../feishu/types.js";
import type { ScheduledDeliveryTarget } from "../scheduled/types.js";

/** 所有即时通讯渠道统一暴露的平台标识。 */
export type ChannelPlatform = "feishu" | "wecom" | "dingtalk";

/** 消息编排只依赖此接口，不直接认识飞书或企微 SDK。 */
export interface Channel {
  readonly platform: ChannelPlatform;
  reply(messageId: string, message: OutboundMessage): Promise<void>;
  send?(chatId: string, message: OutboundMessage): Promise<SentMessage>;
  sendScheduled?(target: ScheduledDeliveryTarget, message: OutboundMessage): Promise<SentMessage>;
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  getChatMode?(chatId: string): Promise<ChatMode>;
  getMessage?(messageId: string): Promise<FeishuMessage | undefined>;
  listHistory?(request: HistoryRequest): Promise<HistoryPage>;
  downloadAttachment?(messageId: string, key: string): Promise<{ data: Buffer; filename?: string }>;
  downloadImage?(messageId: string, imageKey: string): Promise<DownloadedImage>;
  finalizeReplyCard?(cardId: string, text: string): Promise<void>;
  updateReplyCard?(messageId: string, text: string, cardId?: string, inThread?: boolean): Promise<string>;
  indicateProcessing?(messageId: string): Promise<{ streamId: string } | undefined>;
  indicateStream?(messageId: string, streamId: string, text: string, finish: boolean, isError?: boolean): Promise<void>;
}
