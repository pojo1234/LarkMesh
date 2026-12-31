/** 处理渠道事件、命令和问答，协调同一会话的执行顺序。 */
import { defaultAssistantName, type Config } from "../config.js";
import { toolActivity, type Activity } from "../activity.js";
import type { AgentRuntime, AgentTurnRequest } from "../agent/runtime.js";
import {
  chatKind, conversationPolicy, conversationScope, scopeKey, scopeKind, topicId,
  type AccessSource, type BotAddedEvent, type WelcomeEvent, type Channel, type MessageSource, type IncomingMessage, type OutboundMessage,
} from "../channels/channel.js";
import type { MemoryStore } from "../memory/store.js";
import type { ScheduledRepository } from "../scheduled/store.js";
import { ScheduledJobService } from "../scheduled/service.js";
import { scheduledCommand } from "../tools/scheduled.js";
import type { SelectionRequests } from "../interaction/selection.js";
import { stableId } from "../storage.js";
import { handleClaimedEvent, messageClaimKey, messageClaimType, wecomEnterChatClaimKey, type EventClaimRepository } from "./claims.js";
import { MessageContext, InputError } from "./context.js";
import { helpText, welcome, wecomWelcome } from "./instructions.js";
import { MessageReply } from "./reply.js";
import { runInSession, type ConversationRepository } from "./repository.js";

interface MessageServices {
  memory: MemoryStore;
  conversations: ConversationRepository;
  scheduled: ScheduledRepository;
  events: EventClaimRepository;
  isCurrent?: () => boolean;
  access?: (source: AccessSource) => boolean;
  recordActivity?: (event: Activity) => void;
  transcription?: Config["transcription"];
}

/** 编排消息幂等、命令和会话，渠道回复及上下文准备各自独立。 */
export class MessageService {
  private readonly context: MessageContext;

  /** 绑定当前机器人，各渠道共用存储和执行策略。 */
  constructor(
    private readonly agent: AgentRuntime,
    private readonly channel: Channel,
    private readonly stores: MessageServices,
    private readonly agentName: string = defaultAssistantName,
    private readonly selections?: SelectionRequests,
  ) {
    this.context = new MessageContext(channel, stores.memory, stores.scheduled, stores.transcription);
  }

  /** 访问检查在领取事件前完成，所有渠道共用成功确认和失败释放路径。 */
  async handle(message: IncomingMessage): Promise<void> {
    if (message.senderType !== "user" || !message.addressed) return;
    const { platform } = this.channel;
    const { messageId, chatId, senderOpenId } = message;
    const started = Date.now();
    if (this.stores.access?.({ platform, chatId, senderOpenId }) === false) {
      this.recordMessage(message, "denied", started);
      return;
    }
    const key = messageClaimKey(platform, this.channel.botId ?? "", messageId);
    await handleClaimedEvent(this.stores.events, key, messageClaimType(platform), async () => {
      if (["text", "post"].includes(message.messageType) && !message.text &&
          !message.imageKeys?.length && !message.files?.length && !message.parentId && !message.quote) return;

      const reply = new MessageReply(this.channel, messageId);
      try {
        await reply.start();
        const answer = await this.answer(message, reply);
        if (answer) await reply.send(answer);
        await reply.finish(true);
        this.recordMessage(message, "completed", started);
      } catch (error) {
        this.recordMessage(message, "failed", started);
        await reply.fail(error);
        throw error;
      }
    });
  }

  /** 企微回复流有时限，超时后停止排队、模型调用和后续绑定写入。 */
  private async answer(message: IncomingMessage, reply: MessageReply) {
    const { timeoutMs } = conversationPolicy[this.channel.platform];
    if (!timeoutMs) return this.process(message, reply);
    if (message.messageType === "media") return { kind: "error", text: "当前不支持视频消息。" } as const;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.process(message, reply, controller.signal, Date.now() + timeoutMs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const timeout = new DOMException("Agent 超时", "TimeoutError");
            controller.abort(timeout);
            reject(timeout);
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 活动日志只保存来源与耗时。 */
  private recordMessage(message: IncomingMessage, status: Activity["status"], started: number) {
    this.stores.recordActivity?.({
      channel: this.channel.platform, scope: message.chatId, reference: message.messageId,
      kind: "message", operation: "conversation", status, durationMs: Date.now() - started,
    });
  }

  /** 按群聊或私聊的身份检查权限，拒绝的欢迎事件不占用幂等键。 */
  async handleWelcome(event: WelcomeEvent): Promise<void> {
    const senderOpenId = "senderOpenId" in event ? event.senderOpenId : undefined;
    if (this.stores.access?.({ platform: this.channel.platform, chatId: event.chatId, senderOpenId }) === false) return;
    if ("eventId" in event) return this.handleBotAdded(event);
    return this.handleEnterChat(event.chatId, event.senderOpenId);
  }

  /** 欢迎事件与首轮问答可能同时到达，两者共用同一份初始绑定。 */
  private ensureWelcomeBinding(scope: string) {
    const { conversations } = this.stores;
    return conversations.sessions.run(scope, () => conversations.ensureBinding(scope));
  }

  /** 机器人进群时识别群模式，并为首个会话建立 binding。 */
  private async handleBotAdded(event: BotAddedEvent): Promise<void> {
    const claimId = `bot-added:${event.eventId}`;
    await handleClaimedEvent(this.stores.events, claimId, "bot_added", async () => {
      if (!this.channel.getChatMode || !this.channel.send) {
        throw new Error("主动发送能力未配置");
      }
      const mode = await this.channel.getChatMode(event.chatId);
      await this.stores.conversations.writeChatMode(event.chatId, mode);
      const sent = await this.channel.send(event.chatId, { kind: "welcome", text: welcome(this.agentName) });
      const scope = mode === "group" ? `group:${event.chatId}` : `topic:${event.chatId}:${topicId(sent)}`;
      await this.ensureWelcomeBinding(scope);
    });
  }

  /** 企微进入会话只创建私聊 binding，并以 chatId + userid 作为幂等范围。 */
  private async handleEnterChat(chatId: string, fromUserid: string): Promise<void> {
    const botId = this.channel.botId ?? "";
    const scope = scopeKey(this.channel.platform, botId, "dm", fromUserid);
    const claimKey = wecomEnterChatClaimKey(botId, chatId, fromUserid);
    await handleClaimedEvent(this.stores.events, claimKey, "wecom_enter_chat", async () => {
      await this.ensureWelcomeBinding(scope);
      await this.channel.send?.(chatId, { kind: "welcome", text: wecomWelcome(this.agentName) });
    });
  }

  /** 命令优先处理，常规问答仅准备一次上下文。合并追问由首个回合统一回复。 */
  private async process(message: IncomingMessage, reply: MessageReply, signal?: AbortSignal,
    deadlineAt?: number): Promise<OutboundMessage | undefined> {
    const scope = await this.resolveScope(message);
    signal?.throwIfAborted();
    const source = this.messageSource(message, scope);
    if (/^\/select(?:\s|$)/.test(message.text) && this.selections) {
      const status = this.selections.selectLabel(source, message.text.slice(7));
      return { kind: "status", text: {
        unavailable: "当前没有待选择的卡片。", forbidden: "仅提问者可以选择。",
        invalid: "请在 /select 后填写唯一的完整选项名称。", selected: "已收到选择。",
      }[status] };
    }
    if (this.selections?.isWaiting(source.platform, scope)) {
      return { kind: "status", text: "当前会话正在等待卡片选择，请点击卡片上的选项或发送 /select 选项名称。" };
    }
    if (message.text.startsWith("/")) {
      const command = await this.command(message.text, source, signal);
      if (command) return command;
    }
    if (!["text", "post", "image", "file", "audio"].includes(message.messageType)) {
      return { kind: "error", text: "暂时无法处理这类消息。发送 /help 查看用法。" };
    }
    const inThread = scopeKind(scope) === "topic";
    try {
      const turn = await this.runTurn(message, {
        source, signal, deadlineAt, isCurrent: this.stores.isCurrent,
        scopeId: stableId(scope),
        onProgress: (text) => reply.progress(text, inThread),
        onToolFinished: toolActivity(this.stores.recordActivity, source),
      });
      if (turn.shouldReply !== false) return { kind: "answer", text: turn.text };
    } catch (error) {
      if (error instanceof InputError) return { kind: "error", text: error.message };
      throw error;
    }
  }

  /** 在队列内读取并提交绑定，后续消息总能接上前一轮实际生成的文件。 */
  private async runTurn(message: IncomingMessage, request: Omit<AgentTurnRequest, "prompt">) {
    const { scope } = request.source;
    const { conversations } = this.stores;
    const allowSteer = this.agent.trySteer && conversationPolicy[request.source.platform].allowSteer &&
      message.messageType === "text" && !message.parentId && !message.quote && !message.imageKeys?.length && !message.files?.length;
    let input: Awaited<ReturnType<MessageContext["prepare"]>> | undefined;
    /** 查询记忆期间保留追问的排队位置，未能合并时复用已准备的上下文。 */
    const tryJoin = async () => {
      input = await this.context.prepare(message, scope);
      return this.agent.trySteer?.({ ...request, ...input });
    };
    return runInSession(conversations, scope, async (sessionFile) => {
      const prepared = input ?? await this.context.prepare(message, scope);
      request.signal?.throwIfAborted();
      return this.agent.run({ ...request, ...prepared, sessionFile });
    }, request.signal, allowSteer ? tryJoin : undefined);
  }

  /** 本地命令不调用模型。重置与同会话的消息和定时结果按顺序执行。 */
  private async command(text: string, source: MessageSource, signal?: AbortSignal): Promise<OutboundMessage | undefined> {
    if (text === "/help") return { kind: "answer", text: helpText(this.agentName, source.platform) };
    if (/^\/tasks(?:\s|$)/.test(text)) {
      signal?.throwIfAborted();
      if (this.stores.isCurrent?.() === false) throw new Error("渠道连接已变更");
      const result = await scheduledCommand(new ScheduledJobService(this.stores.scheduled), source, text);
      return { kind: "status", text: result };
    }
    if (text === "/new") {
      const { conversations } = this.stores;
      await conversations.sessions.run(source.scope, () => {
        signal?.throwIfAborted();
        return conversations.resetBinding(source.scope);
      });
      return { kind: "status", text: "已开启新会话。共享业务记忆仍会保留。" };
    }
    if (text.startsWith("/remember ")) {
      const { created, document } = await this.stores.memory.remember({ body: text.slice(10), kind: "durable", source });
      const status = created ? "已写入长期共享记忆" : "相同共享记忆已经存在";
      return { kind: "status", text: `${status}：${document.title}\nID: ${document.id}` };
    }
    if (text === "/memories" || text.startsWith("/memories ")) {
      const items = await this.stores.memory.search(text.slice(10), 8, source);
      return {
        kind: "answer",
        text: items.map((item) => `- ${item.title} (${item.kind}, ${item.id})`).join("\n") || "没有找到相关共享记忆。",
      };
    }
  }

  /** 只有能区分普通群和话题群的渠道需要查询并缓存群模式。 */
  private async resolveScope(message: IncomingMessage): Promise<string> {
    let mode;
    if (chatKind(message.chatType) === "group" && this.channel.getChatMode) {
      mode = await this.stores.conversations.readChatMode(message.chatId);
      if (!mode) {
        mode = await this.channel.getChatMode(message.chatId);
        await this.stores.conversations.writeChatMode(message.chatId, mode);
      }
    }
    return conversationScope(message, mode, this.channel.platform, this.channel.botId ?? "");
  }

  /** 把当前消息转换成可追溯但不包含正文的记忆来源元数据。 */
  private messageSource(message: IncomingMessage, scope: string): MessageSource {
    return {
      platform: this.channel.platform,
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
