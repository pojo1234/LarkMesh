import type { AgentRuntime, ConversationHistoryReader } from "../agent/runtime.js";
import type { OutboundMessage } from "../feishu/cards.js";
import type { ConversationRepository } from "./repository.js";
import { conversationScope } from "../feishu/events.js";
import {
  type BotAddedEvent,
  type ChatMode,
  type DownloadedImage,
  type FeishuMessage,
  type HistoryPage,
  type HistoryRequest,
  type IncomingMessage,
  type SentMessage,
} from "../feishu/types.js";
import type { MemoryStore, MemorySource } from "../memory/store.js";
import type { ScheduledRepository } from "../scheduled/store.js";
import { stableId } from "../storage.js";
import type { EventClaimRepository } from "./claims.js";

interface MessageChannel {
  reply(messageId: string, message: OutboundMessage): Promise<void>;
  send?(chatId: string, message: OutboundMessage): Promise<SentMessage>;
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  getChatMode?(chatId: string): Promise<ChatMode>;
  getMessage?(messageId: string): Promise<FeishuMessage | undefined>;
  listHistory?(request: HistoryRequest): Promise<HistoryPage>;
  downloadImage?(messageId: string, imageKey: string): Promise<DownloadedImage>;
}

const MAX_QUOTE_DEPTH = 10;
const promptText = (value: string): string => value
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll("\"", "&quot;");

const welcome = (agentName: string) => [
  `大家好，我是${agentName}。`,
  "",
  "可以直接向我咨询业务问题，也可以发送截图让我协助分析。",
  "群聊中请 @我；话题群中每个话题会保持独立上下文。发送 /help 查看能力。",
].join("\n");

/** 编排飞书事件、会话 binding、共享记忆与 Agent，不承载具体飞书 API 实现。 */
export class MessageService {
  private readonly conversations: ConversationRepository;
  private readonly memory: MemoryStore;
  private readonly scheduled: ScheduledRepository;
  private readonly events: EventClaimRepository;

  constructor(
    private readonly agent: AgentRuntime,
    private readonly channel: MessageChannel,
    stores: {
      memory: MemoryStore;
      conversations: ConversationRepository;
      scheduled: ScheduledRepository;
      events: EventClaimRepository;
    },
    private readonly agentName = "LarkMesh",
  ) {
    this.conversations = stores.conversations;
    this.memory = stores.memory;
    this.scheduled = stores.scheduled;
    this.events = stores.events;
  }

  /** 消息总入口：先过滤和去重，再统一维护处理中、完成或失败表情。 */
  async handle(message: IncomingMessage): Promise<void> {
    if (message.senderType !== "user" || !message.addressed) return;
    if (!(await this.events.claim(message.messageId, "message"))) return;
    const reactionId = await this.tryAddReaction(message.messageId, "Typing");
    try {
      await this.process(message);
      await this.events.complete(message.messageId);
      await this.finishReaction(message.messageId, reactionId, "DONE");
    } catch (error) {
      await this.events.release(message.messageId, error);
      await this.finishReaction(message.messageId, reactionId, "ERROR");
      try {
        await this.channel.reply(message.messageId, {
          kind: "error",
          text: "处理失败，请稍后重试；如果持续失败请联系维护人员。",
        });
      } catch (replyError) {
        console.error("failed to send Feishu error reply", replyError);
      }
      throw error;
    }
  }

  /** 表情回复是辅助状态，权限或网络失败不能阻断正常回答。 */
  private async tryAddReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    if (!this.channel.addReaction) return undefined;
    try {
      return await this.channel.addReaction(messageId, emojiType);
    } catch (error) {
      console.warn("failed to add Feishu reaction", { messageId, emojiType, error });
      return undefined;
    }
  }

  /** 移除 Typing 并写入最终状态；删除失败时仍尝试添加 DONE/ERROR。 */
  private async finishReaction(
    messageId: string,
    reactionId: string | undefined,
    emojiType: "DONE" | "ERROR",
  ): Promise<void> {
    if (reactionId && this.channel.removeReaction) {
      try {
        await this.channel.removeReaction(messageId, reactionId);
      } catch (error) {
        console.warn("failed to remove Feishu reaction", { messageId, reactionId, error });
      }
    }
    await this.tryAddReaction(messageId, emojiType);
  }

  /** 机器人进群时识别群模式，并为普通群或欢迎话题建立首个会话 binding。 */
  async handleBotAdded(event: BotAddedEvent): Promise<void> {
    const claimId = `bot-added:${event.eventId}`;
    if (!(await this.events.claim(claimId, "bot_added"))) return;
    try {
      if (!this.channel.getChatMode || !this.channel.send) {
        throw new Error("飞书主动发送能力未配置");
      }
      const mode = await this.channel.getChatMode(event.chatId);
      await this.conversations.writeChatMode(event.chatId, mode);
      if (mode === "group") {
        await this.conversations.ensureBinding(`group:${event.chatId}`);
        await this.channel.send(event.chatId, { kind: "welcome", text: welcome(this.agentName) });
      } else {
        const sent = await this.channel.send(event.chatId, { kind: "welcome", text: welcome(this.agentName) });
        const topicId = sent.threadId ?? sent.rootId ?? sent.messageId;
        await this.conversations.ensureBinding(`topic:${event.chatId}:${topicId}`);
      }
      await this.events.complete(claimId);
    } catch (error) {
      await this.events.release(claimId, error);
      throw error;
    }
  }

  /** 处理命令、图片和普通问答，并把飞书上下文转换成受控的模型 Prompt。 */
  private async process(message: IncomingMessage): Promise<void> {
    const scope = await this.resolveScope(message);
    const agentScopeId = stableId(scope);

    if (message.text === "/help") {
      await this.channel.reply(message.messageId, {
        kind: "answer",
        text: [
          `${this.agentName} 当前支持：`,
          "- 直接发送问题",
          "- 发送图片进行识别和问题分析",
          "- 回复一条消息并 @我，我会自动读取最多 10 层引用内容",
          "- 需要回顾前文时，我可以按需读取当前飞书会话历史",
          "- /new 开启新会话",
          "- /remember 内容 写入长期共享记忆",
          "- /memories [关键词] 查询共享记忆",
          "- 可以用自然语言创建一次性或周期定时任务",
          "- /skill:issue-analysis 问题 使用标准排查 Skill",
        ].join("\n"),
      });
      return;
    }

    if (message.text === "/new") {
      await this.conversations.resetBinding(scope);
      await this.channel.reply(message.messageId, {
        kind: "status",
        text: "已开启新会话。共享业务记忆仍会保留。",
      });
      return;
    }

    if (message.text.startsWith("/remember ")) {
      const result = await this.memory.remember({
        body: message.text.slice(10),
        kind: "durable",
        source: this.memorySource(message, scope),
      });
      await this.channel.reply(message.messageId, {
        kind: "status",
        text: result.created
          ? `已写入长期共享记忆：${result.document.title}\nID: ${result.document.id}`
          : `相同共享记忆已经存在：${result.document.title}\nID: ${result.document.id}`,
      });
      return;
    }

    if (message.text === "/memories" || message.text.startsWith("/memories ")) {
      const results = await this.memory.search(message.text.slice(10));
      await this.channel.reply(message.messageId, {
        kind: "answer",
        text: results.length
          ? results.map((item) => `- ${item.title} (${item.kind}, ${item.id})`).join("\n")
          : "没有找到相关共享记忆。",
      });
      return;
    }

    if (!new Set(["text", "post", "image"]).has(message.messageType)) {
      await this.channel.reply(message.messageId, {
        kind: "error",
        text: "暂时只支持文字和图片消息。发送 /help 查看用法。",
      });
      return;
    }

    if (["text", "post"].includes(message.messageType)
      && !message.text
      && !message.imageKey
      && !message.parentId) return;

    let userText = message.text;
    if (message.messageType === "image" || message.imageKey) {
      if (!message.imageKey) throw new Error("图片消息缺少 image_key");
      if (!this.agent.supportsImages) {
        await this.channel.reply(message.messageId, {
          kind: "error",
          text: "当前 Runtime 模型尚未启用图片识别能力。",
        });
        return;
      }
      if (!this.channel.downloadImage) throw new Error("飞书图片下载能力未配置");
      const image = await this.channel.downloadImage(message.messageId, message.imageKey);
      const request = userText || "请识别图片内容，并判断其中可见的问题。";
      const observation = await this.agent.analyzeImage(image, request);
      userText = `${request}\n\n<image_observation>\n${observation}\n</image_observation>`;
    }

    const binding = await this.conversations.ensureBinding(scope);
    const memories = await this.memory.search(userText);
    const memoryContext = memories.length
      ? memories.map((item) => {
        const sourceType = item.sources.at(-1)?.scope.split(":", 1)[0] ?? "unknown";
        return `- [${item.id}] ${item.body}\n  类型: ${item.kind}; 记录时间: ${item.updatedAt}; 来源: ${sourceType}`;
      }).join("\n")
      : "（未检索到相关共享记忆）";
    const memoryBlock = `<shared_memory>\n${memoryContext}\n</shared_memory>`;
    const quoteBlock = await this.quotedContext(message, userText, scope);
    const contextBlocks = [memoryBlock, quoteBlock].filter(Boolean).join("\n\n");
    const prompt = userText.startsWith("/skill:")
      ? `${userText} \n\n${contextBlocks}`
      : `${contextBlocks}\n\n用户消息：${userText || "请结合我引用的消息回答。"}`;
    const turn = await this.agent.run({
      scopeId: agentScopeId,
      sessionFile: binding.sessionFile,
      prompt,
      source: this.memorySource(message, scope),
      history: this.historyReader(message, scope),
    });
    // 运行中的追问由首条消息对应的活动任务统一回复，避免同一答案在群里重复发送。
    if (turn.shouldReply === false) return;
    await this.conversations.writeBinding({
      scope,
      sessionId: turn.sessionId,
      sessionFile: turn.sessionFile,
      generation: binding.generation,
      updatedAt: new Date().toISOString(),
    });
    await this.channel.reply(message.messageId, { kind: "answer", text: turn.text });
  }

  /** 沿 parent_id 读取最多十层引用；循环、跨群、删除或不可见消息会终止追溯。 */
  private async quotedContext(message: IncomingMessage, request: string, scope: string): Promise<string> {
    if (!message.parentId) return "";
    if (!this.channel.getMessage) return "<quoted_messages unavailable=\"true\" />";

    const quoted: string[] = [];
    const seen = new Set<string>();
    let messageId: string | undefined = message.parentId;
    for (let depth = 0; messageId && depth < MAX_QUOTE_DEPTH && !seen.has(messageId); depth += 1) {
      seen.add(messageId);
      const delivery = await this.scheduled.readDelivery(messageId);
      if (delivery?.scope === scope) {
        const run = await this.scheduled.readRun(delivery.runId);
        quoted.push([
          `<quoted_scheduled_result message_id="${promptText(messageId)}" job_id="${promptText(delivery.jobId)}" run_id="${promptText(delivery.runId)}">`,
          promptText(run?.result ?? run?.error ?? "[定时任务结果不可用]"),
          "</quoted_scheduled_result>",
        ].join("\n"));
        break;
      }
      let item: FeishuMessage | undefined;
      try {
        item = await this.channel.getMessage(messageId);
      } catch (error) {
        console.warn("failed to read quoted Feishu message", { messageId, error });
        quoted.push("<quoted_message unavailable=\"true\" />");
        break;
      }
      if (!item || item.deleted || (item.chatId && item.chatId !== message.chatId)) break;

      let imageObservation = "";
      if (item.imageKey) {
        if (!this.agent.supportsImages) {
          imageObservation = "[当前模型未启用图片识别]";
        } else if (this.channel.downloadImage) {
          try {
            const image = await this.channel.downloadImage(item.messageId, item.imageKey);
            imageObservation = await this.agent.analyzeImage(
              image,
              request || "请识别被引用图片的内容和可见问题。",
            );
          } catch (error) {
            console.warn("failed to analyze quoted Feishu image", { messageId: item.messageId, error });
            imageObservation = "[引用图片读取或识别失败]";
          }
        }
      }
      const body = [item.text, imageObservation].filter(Boolean).join("\n");
      quoted.push([
        `<quoted_message message_id="${promptText(item.messageId)}" sender="${promptText(item.senderName ?? item.senderId ?? "unknown")}" type="${promptText(item.messageType)}"${item.createTime ? ` create_time="${promptText(item.createTime)}"` : ""}>`,
        promptText(body || "[空消息]"),
        "</quoted_message>",
      ].join("\n"));
      messageId = item.parentId;
    }
    return quoted.length ? `<quoted_messages>\n${quoted.reverse().join("\n")}\n</quoted_messages>` : "";
  }

  /**
   * 为模型提供只读历史读取闭包。
   * 普通群/私聊绑定 chat_id，话题群绑定 thread_id，并限制在当前消息之前。
   */
  private historyReader(message: IncomingMessage, scope: string): ConversationHistoryReader | undefined {
    if (!this.channel.listHistory) return undefined;
    const threadId = scope.startsWith("topic:")
      ? message.threadId ?? message.rootId ?? message.messageId
      : undefined;
    return async ({ limit, pageToken }) => {
      const page = await this.channel.listHistory!({
        chatId: message.chatId,
        threadId,
        beforeTime: message.createTime,
        limit,
        pageToken,
      });
      const before = Number(message.createTime);
      const messages = page.messages
        .filter((item) => !item.deleted && item.messageId !== message.messageId)
        .filter((item) => !Number.isFinite(before) || !item.createTime || Number(item.createTime) < before)
        .slice(0, limit)
        .reverse()
        .map((item) => ({
          messageId: item.messageId,
          sender: item.senderName ?? item.senderId ?? item.senderType ?? "unknown",
          createTime: item.createTime,
          messageType: item.messageType,
          text: item.text,
        }));
      return {
        messages,
        hasMore: page.hasMore,
        pageToken: page.pageToken,
      };
    };
  }

  /** 解析私聊、普通群和话题群的逻辑 scope；群模式首次读取后落盘缓存。 */
  private async resolveScope(message: IncomingMessage): Promise<string> {
    if (message.chatType === "p2p") return conversationScope(message);
    let mode = await this.conversations.readChatMode(message.chatId);
    if (!mode) {
      if (!this.channel.getChatMode) throw new Error("无法识别飞书群类型");
      mode = await this.channel.getChatMode(message.chatId);
      await this.conversations.writeChatMode(message.chatId, mode);
    }
    return conversationScope(message, mode);
  }

  /** 把当前飞书消息转换成可追溯但不包含正文的记忆来源元数据。 */
  private memorySource(message: IncomingMessage, scope: string): MemorySource {
    return {
      platform: "feishu",
      messageId: message.messageId,
      chatId: message.chatId,
      chatType: message.chatType,
      scope,
      senderOpenId: message.senderOpenId,
      rootId: message.rootId,
      threadId: message.threadId,
      occurredAt: message.createTime,
    };
  }
}
