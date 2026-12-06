import type { AgentRuntime } from "./agent.js";
import type { OutboundMessage } from "./card.js";
import { ConversationStore, type ChatMode } from "./conversation.js";
import {
  conversationScope,
  type BotAddedEvent,
  type DownloadedImage,
  type IncomingMessage,
  type SentMessage,
} from "./feishu.js";
import { MemoryStore, type MemorySource } from "./memory.js";
import { claimMessage, releaseMessage, stableId, type DataPaths } from "./storage.js";

interface MessageChannel {
  reply(messageId: string, message: OutboundMessage): Promise<void>;
  send?(chatId: string, message: OutboundMessage): Promise<SentMessage>;
  getChatMode?(chatId: string): Promise<ChatMode>;
  downloadImage?(messageId: string, imageKey: string): Promise<DownloadedImage>;
}

const WELCOME = [
  "大家好，我是小本。",
  "",
  "可以直接向我咨询业务问题，也可以发送截图让我协助分析。",
  "群聊中请 @我；话题群中每个话题会保持独立上下文。发送 /help 查看能力。",
].join("\n");

export class MessageService {
  private readonly conversations: ConversationStore;
  private readonly memory: MemoryStore;

  constructor(
    private readonly paths: DataPaths,
    private readonly agent: AgentRuntime,
    private readonly channel: MessageChannel,
  ) {
    this.conversations = new ConversationStore(paths);
    this.memory = new MemoryStore(paths.memory, paths.longTermMemory);
  }

  async handle(message: IncomingMessage): Promise<void> {
    if (!(await claimMessage(this.paths.dedup, message.messageId))) return;
    try {
      await this.process(message);
    } catch (error) {
      await releaseMessage(this.paths.dedup, message.messageId);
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

  async handleBotAdded(event: BotAddedEvent): Promise<void> {
    const claimId = `bot-added:${event.eventId}`;
    if (!(await claimMessage(this.paths.dedup, claimId))) return;
    try {
      if (!this.channel.getChatMode || !this.channel.send) {
        throw new Error("飞书主动发送能力未配置");
      }
      const mode = await this.channel.getChatMode(event.chatId);
      await this.conversations.writeChatMode(event.chatId, mode);
      if (mode === "group") {
        await this.conversations.ensureBinding(`group:${event.chatId}`);
        await this.channel.send(event.chatId, { kind: "welcome", text: WELCOME });
        return;
      }

      const sent = await this.channel.send(event.chatId, { kind: "welcome", text: WELCOME });
      const topicId = sent.threadId ?? sent.rootId ?? sent.messageId;
      await this.conversations.ensureBinding(`topic:${event.chatId}:${topicId}`);
    } catch (error) {
      await releaseMessage(this.paths.dedup, claimId);
      throw error;
    }
  }

  private async process(message: IncomingMessage): Promise<void> {
    if (message.senderType !== "user" || !message.addressed) return;
    const scope = await this.resolveScope(message);
    const agentScopeId = stableId(scope);

    if (message.text === "/help") {
      await this.channel.reply(message.messageId, {
        kind: "answer",
        text: [
          "小本当前支持：",
          "- 直接发送问题",
          "- 发送图片进行识别和问题分析",
          "- /new 开启新会话",
          "- /remember 内容 写入长期共享记忆",
          "- /memories [关键词] 查询共享记忆",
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

    if (["text", "post"].includes(message.messageType) && !message.text && !message.imageKey) return;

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
      await this.channel.reply(message.messageId, { kind: "status", text: "收到图片，正在识别和分析…" });
      const image = await this.channel.downloadImage(message.messageId, message.imageKey);
      const request = userText || "请识别图片内容，并判断其中可见的问题。";
      const observation = await this.agent.analyzeImage(image, request);
      userText = `${request}\n\n<image_observation>\n${observation}\n</image_observation>`;
    } else {
      await this.channel.reply(message.messageId, { kind: "status", text: "收到，正在处理…" });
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
    const prompt = userText.startsWith("/skill:")
      ? `${userText} \n\n${memoryBlock}`
      : `${memoryBlock}\n\n用户消息：${userText}`;
    const turn = await this.agent.run({
      scopeId: agentScopeId,
      sessionFile: binding.sessionFile,
      prompt,
      source: this.memorySource(message, scope),
    });
    await this.conversations.writeBinding({
      scope,
      sessionId: turn.sessionId,
      sessionFile: turn.sessionFile,
      generation: binding.generation,
      updatedAt: new Date().toISOString(),
    });
    await this.channel.reply(message.messageId, { kind: "answer", text: turn.text });
  }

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
