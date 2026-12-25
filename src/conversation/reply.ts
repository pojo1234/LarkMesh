import type { Channel, OutboundMessage } from "../channels/channel.js";

const CARD_LIMIT = 3000;
const UPDATE_INTERVAL_MS = 1200;

/** 每条消息各自持有卡片和表情状态，终态发送前等待最后一次进度更新。 */
export class MessageReply {
  private cardId?: string;
  private reactionId?: string;
  private pending?: Promise<void>;
  private lastUpdate = 0;
  private closed = false;
  private inThread = false;

  /** 每条入站消息独立跟踪回复状态，避免并发回合串用卡片。 */
  constructor(private readonly channel: Channel, private readonly messageId: string) {}

  /** 按渠道能力显示处理中状态。 */
  async start() {
    await this.channel.updateProgress?.(this.messageId, "正在处理...").catch((error) => {
      console.warn("conversation_progress_failed", { messageId: this.messageId, error });
    });
    this.reactionId = await this.tryAddReaction("Typing");
  }

  /** 限制刷新频率，慢请求未结束时跳过中间帧。 */
  progress(text: string, inThread: boolean) {
    if (this.closed || this.pending || Date.now() - this.lastUpdate < UPDATE_INTERVAL_MS) return;
    this.inThread = inThread;
    this.lastUpdate = Date.now();
    this.pending = this.update(text, inThread).catch((error) => {
      console.warn("conversation_progress_failed", { messageId: this.messageId, error });
    }).finally(() => { this.pending = undefined; });
  }

  /** 企微复用首帧的流，飞书首次更新创建卡片。 */
  private async update(text: string, inThread: boolean) {
    if (this.channel.updateProgress) {
      await this.channel.updateProgress(this.messageId, text);
    } else if (this.channel.updateReplyCard && text.length <= CARD_LIMIT) {
      this.cardId = await this.channel.updateReplyCard(this.messageId, text, this.cardId, inThread);
    }
  }

  /** 优先复用进度卡片，正文过长或更新失败时转普通回复。 */
  async send(message: OutboundMessage) {
    if (this.closed) return;
    this.closed = true;
    await this.pending;
    const { messageId, cardId, channel } = this;
    if (cardId && channel.updateReplyCard) {
      try {
        const fits = message.text.length <= CARD_LIMIT && (channel.fitsReplyCard?.(message.text) ?? true);
        const text = fits ? message.text : "处理完成，完整结果见后续回复。";
        if (channel.finalizeReplyCard) await channel.finalizeReplyCard(cardId, text);
        else await channel.updateReplyCard(messageId, text, cardId, this.inThread);
        if (fits) return;
      } catch (error) {
        console.warn("conversation_final_card_failed", { messageId, error });
      }
    }
    await channel.reply(messageId, message);
  }

  /** 失败反馈不暴露底层异常，发送失败也不覆盖原始错误。 */
  async fail(error: unknown) {
    await this.finish(false);
    const text = error instanceof Error && error.name === "TimeoutError"
      ? "处理超时，部分操作可能已完成。定时任务请先用 /tasks 核对，避免重复创建。"
      : "处理失败，请稍后重试；如果持续失败请联系维护人员。";
    try {
      await this.send({ kind: "error", text });
    } catch (replyError) {
      console.error("failed to send error reply", replyError);
    }
  }

  /** 表情回复是辅助状态，权限或网络失败不能阻断正常回答。 */
  private async tryAddReaction(emojiType: string): Promise<string | undefined> {
    const { messageId } = this;
    if (!this.channel.addReaction) return undefined;
    try {
      return await this.channel.addReaction(messageId, emojiType);
    } catch (error) {
      console.warn("failed to add reaction", { messageId, emojiType, error });
      return undefined;
    }
  }

  /** 移除 Typing 并写入最终状态。 */
  async finish(success: boolean) {
    const { reactionId, messageId } = this;
    if (reactionId && this.channel.removeReaction) {
      try { await this.channel.removeReaction(messageId, reactionId); } catch (error) {
        console.warn("failed to remove reaction", { messageId, reactionId, error });
      }
    }
    await this.tryAddReaction(success ? "DONE" : "ERROR");
  }
}
