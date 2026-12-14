import type { Config } from "../config.js";
import type { Activity } from "../admin/store.js";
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
import { readAttachmentText, transcribeAttachment } from "../tools/attachment.js";
import { dingtalkScope } from "../dingtalk/events.js";
import type { Channel } from "./channel.js";
import {
  wecomConversationScope,
  wecomEnterChatClaimKey,
  extractQuote as extractWecomQuote,
} from "../wecom/events.js";

const MAX_QUOTE_DEPTH = 10;
const AGENT_TIMEOUT_MS = 300_000;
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

const wecomWelcome = (agentName: string) => [
  `你好，我是${agentName}。`,
  "",
  "可以直接向我咨询业务问题。",
  "群聊中请 @我。发送 /help 查看能力。",
].join("\n");

/** 编排飞书/企微事件、会话 binding 与 Agent，不承载具体 IM API 实现。 */
export class MessageService {
  private readonly conversations: ConversationRepository;
  private readonly memory: MemoryStore;
  private readonly scheduled: ScheduledRepository;
  private readonly events: EventClaimRepository;
  private readonly access?: (source: Pick<MemorySource, "platform" | "chatId" | "senderOpenId">) => boolean;
  private readonly transcription?: Config["transcription"];
  private readonly recordActivity?: (event: Activity) => void;

  constructor(
    private readonly agent: AgentRuntime,
    private readonly channel: Channel,
    stores: {
      memory: MemoryStore;
      conversations: ConversationRepository;
      scheduled: ScheduledRepository;
      events: EventClaimRepository;
      access?: MessageService["access"];
      recordActivity?: MessageService["recordActivity"];
      transcription?: Config["transcription"];
    },
    private readonly agentName = "LarkMesh",
    private readonly channelBotId = "",
    private readonly isAwaitingSelection?: (scope: string) => boolean,
  ) {
    this.conversations = stores.conversations;
    this.memory = stores.memory;
    this.scheduled = stores.scheduled;
    this.events = stores.events;
    this.access = stores.access;
    this.recordActivity = stores.recordActivity;
    this.transcription = stores.transcription;
  }

  /** 消息总入口：先过滤和去重。企微走 stream 状态，飞书走 reaction。 */
  /** 消息入口统一做用户过滤、渠道幂等和飞书/企微状态分流。 */
  async handle(message: IncomingMessage): Promise<void> {
    if (message.senderType !== "user" || !message.addressed) return;
    const { platform } = this.channel;
    const started = Date.now();
    if (this.access && !this.access({ platform, chatId: message.chatId, senderOpenId: message.senderOpenId })) {
      this.recordMessage(message, "denied", started);
      return;
    }
    const claimKey = platform !== "feishu" && this.channelBotId
      ? `${platform}:${this.channelBotId}:${message.messageId}`
      : message.messageId;
    const eventType = platform === "feishu" ? "message" : `${platform}_message` as const;
    if (!(await this.events.claim(claimKey, eventType))) return;

    // 企微通道：用 stream 状态指示替代 reaction
    if (this.channel.platform === "wecom") {
      await this.handleWecom(message, claimKey, started);
      return;
    }

    // 飞书通道：用 reaction 状态指示
    const reactionId = await this.tryAddReaction(message.messageId, "Typing");
    try {
      await this.process(message);
      await this.events.complete(claimKey);
      this.recordMessage(message, "completed", started);
      await this.finishReaction(message.messageId, reactionId, "DONE");
    } catch (error) {
      await this.events.release(claimKey, error);
      this.recordMessage(message, "failed", started);
      await this.finishReaction(message.messageId, reactionId, "ERROR");
      try {
        await this.channel.reply(message.messageId, {
          kind: "error",
          text: "处理失败，请稍后重试；如果持续失败请联系维护人员。",
        });
      } catch (replyError) {
        console.error("failed to send error reply", replyError);
      }
      throw error;
    }
  }

  /** 管理企微回复流、处理超时和事件领取状态。 */
  private async handleWecom(message: IncomingMessage, claimKey: string, started: number): Promise<void> {
    if (message.messageType === "media") {
      await this.events.complete(claimKey);
      if (this.channel.indicateStream && this.channel.indicateProcessing) {
        const indicator = await this.channel.indicateProcessing(message.messageId);
        if (indicator) {
          await this.channel.indicateStream(
            message.messageId,
            indicator.streamId,
            "当前不支持视频消息。",
            true,
          );
        }
      }
      return;
    }

    // 无文本内容：正常完成幂等 Claim，避免空消息长期占用租约。
    if (!message.text && message.messageType === "text") {
      await this.events.complete(claimKey);
      return;
    }

    // 先发"处理中"，然后执行 Agent
    let streamId: string | undefined;
    if (this.channel.indicateProcessing) {
      const indicator = await this.channel.indicateProcessing(message.messageId);
      streamId = indicator?.streamId;
    }

    const controller = new AbortController();
    const deadlineAt = Date.now() + AGENT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.process(message, () => !controller.signal.aborted, streamId, deadlineAt, controller.signal).then(() => "ok" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), AGENT_TIMEOUT_MS);
        }),
      ]);

      if (result === "timeout") {
        controller.abort();
        if (streamId && this.channel.indicateStream) {
          await this.channel.indicateStream(
            message.messageId,
            streamId,
            "处理超时，请简化问题后重试。",
            true,
            true,
          );
        }
        await this.events.release(claimKey, new Error("Agent 超时"));
        this.recordMessage(message, "failed", started);
        return;
      }

      await this.events.complete(claimKey);
      this.recordMessage(message, "completed", started);
    } catch (error) {
      this.recordMessage(message, "failed", started);
      if (streamId && this.channel.indicateStream) {
        const errMsg = error instanceof Error ? error.message : "处理失败";
        await this.channel.indicateStream(
          message.messageId,
          streamId,
          `处理失败，请稍后重试：${errMsg}`,
          true,
          true,
        );
      }
      await this.events.release(claimKey, error);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private recordMessage(message: IncomingMessage, status: Activity["status"], started: number) {
    this.recordActivity?.({
      channel: this.channel.platform, scope: message.chatId, reference: message.messageId,
      kind: "message", operation: "conversation", status, durationMs: Date.now() - started,
    });
  }

  /** 表情回复是辅助状态，权限或网络失败不能阻断正常回答。 */
  private async tryAddReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    if (!this.channel.addReaction) return undefined;
    try {
      return await this.channel.addReaction(messageId, emojiType);
    } catch (error) {
      console.warn("failed to add reaction", { messageId, emojiType, error });
      return undefined;
    }
  }

  /** 移除 Typing 并写入最终状态。 */
  private async finishReaction(
    messageId: string,
    reactionId: string | undefined,
    emojiType: "DONE" | "ERROR",
  ): Promise<void> {
    if (reactionId && this.channel.removeReaction) {
      try { await this.channel.removeReaction(messageId, reactionId); } catch (error) {
        console.warn("failed to remove reaction", { messageId, reactionId, error });
      }
    }
    await this.tryAddReaction(messageId, emojiType);
  }

  /** 机器人进群时识别群模式，并为首个会话建立 binding。 */
  async handleBotAdded(event: BotAddedEvent): Promise<void> {
    const claimId = `bot-added:${event.eventId}`;
    if (!(await this.events.claim(claimId, "bot_added"))) return;
    try {
      if (!this.channel.getChatMode || !this.channel.send) {
        throw new Error("主动发送能力未配置");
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

  /** 企微进会话事件处理。 */
  /** 企微进入会话只创建私聊 binding，并以 chatId + userid 作为幂等范围。 */
  async handleWecomEnterChat(chatId: string, fromUserid: string): Promise<void> {
    const botId = this.channelBotId;
    const scope = wecomConversationScope(botId, "single", fromUserid);
    const claimKey = wecomEnterChatClaimKey(botId, chatId, fromUserid);
    if (!(await this.events.claim(claimKey, "wecom_enter_chat"))) return;
    try {
      await this.conversations.ensureBinding(scope);
      if (this.channel.send) {
        await this.channel.send(chatId, {
          kind: "welcome",
          text: wecomWelcome(this.agentName),
        });
      }
      await this.events.complete(claimKey);
    } catch (error) {
      await this.events.release(claimKey, error);
    }
  }

  /** 处理命令、文本和普通问答。 */
  private async process(
    message: IncomingMessage,
    shouldReply: () => boolean = () => true,
    streamId?: string,
    deadlineAt?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const { platform } = this.channel;
    const isWecom = platform === "wecom";
    const scope = platform === "dingtalk"
      ? dingtalkScope(this.channelBotId, { kind: message.chatType === "p2p" ? "dm" : "group", id: message.chatId })
      : isWecom ? this.resolveWecomScope(message) : await this.resolveScope(message);
    if (this.isAwaitingSelection?.(scope)) {
      await this.channel.reply(message.messageId, { kind: "status", text: "当前会话正在等待卡片选择，请点击卡片上的选项后继续。" });
      return;
    }
    const source = this.memorySource(message, scope);
    if (this.access && !this.access(source)) return;
    const agentScopeId = stableId(scope);

    if (message.text === "/help") {
      await this.channel.reply(message.messageId, {
        kind: "answer",
        text: platform !== "feishu"
          ? [`${this.agentName} 当前支持：`, "- 发送文字、图片、语音或文件", "- 群聊中 @我 提问", "- /new 开启新会话", "- /remember 内容 写入共享记忆", "- /memories [关键词] 查询共享记忆", "- 可以用自然语言创建一次性或周期定时任务"].join("\n")
          : [
            `${this.agentName} 当前支持：`,
            "- 发送文字、图片或文件。配置转写后也可以发送语音。",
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

    // 共享记忆命令：飞书和企微共用。
    {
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
    }

    if (!new Set(["text", "post", "image", "file", "audio"]).has(message.messageType)) {
      await this.channel.reply(message.messageId, {
        kind: "error",
        text: "暂时无法处理这类消息。发送 /help 查看用法。",
      });
      return;
    }

    if (["text", "post"].includes(message.messageType)
      && !message.text
      && !message.imageKey
      && !message.parentId
      && !message.quote) return;

    let userText = message.text;
    if (message.messageType === "file" || message.messageType === "audio") {
      if (message.messageType === "audio" && message.transcript) {
        userText = message.transcript;
      } else {
        try {
          if (!message.attachmentKey || !this.channel.downloadAttachment) {
            throw new Error("消息缺少可下载的附件");
          }
          const attachment = await this.channel.downloadAttachment(message.messageId, message.attachmentKey);
          if (message.messageType === "audio") {
            userText = await transcribeAttachment(attachment.filename ?? "voice.opus", attachment.data, this.transcription);
          } else {
            const filename = message.attachmentName ?? attachment.filename ?? "attachment";
            const content = await readAttachmentText(filename, attachment.data);
            userText = `请处理以下聊天附件。\n${JSON.stringify({ filename, content })}`;
          }
        } catch (error) {
          await this.channel.reply(message.messageId, {
            kind: "error",
            text: error instanceof Error ? error.message : "附件处理失败。",
          });
          return;
        }
      }
    }
    if ((isWecom && (message.messageType === "image" || (message.messageType === "post" && message.imageKey))) || (!isWecom && (message.messageType === "image" || message.imageKey))) {
      if (!message.imageKey) throw new Error("图片消息缺少 image_key");
      if (!this.agent.supportsImages) {
        await this.channel.reply(message.messageId, {
          kind: "error",
          text: "当前 Runtime 模型尚未启用图片识别能力。",
        });
        return;
      }
      if (!this.channel.downloadImage) throw new Error("图片下载能力未配置");
      const keys = message.imageKeys?.length ? message.imageKeys : [message.imageKey];
      if (keys.length > 6) throw new Error("单条消息最多分析 6 张图片");
      const request = userText || "请识别图片内容，并判断其中可见的问题。";
      const images: DownloadedImage[] = [];
      for (const key of keys) images.push(await this.channel.downloadImage(message.messageId, key));
      const observation = images.length > 1 && this.agent.analyzeImages
        ? await this.agent.analyzeImages(images, request)
        : (await Promise.all(images.map((image) => this.agent.analyzeImage(image, request)))).join("\n");
      userText = `${request}\n\n<image_observation>\n${observation}\n</image_observation>`;
    }

    const binding = await this.conversations.ensureBinding(scope);

    // 共享记忆检索：飞书和企微共用同一份 Markdown Store 和来源格式。
    const memories = await this.memory.search(userText);
    const memoryContext = memories.length
      ? memories.map((item) => {
        const sourceType = item.sources.at(-1)?.scope.split(":", 1)[0] ?? "unknown";
        return `- [${item.id}] ${item.body}\n  类型: ${item.kind}; 记录时间: ${item.updatedAt}; 来源: ${sourceType}`;
      }).join("\n")
      : "（未检索到相关共享记忆）";
    const memoryBlock = isWecom ? "" : `<shared_memory>\n${memoryContext}\n</shared_memory>`;

    const quoteBlock = platform === "feishu"
      ? await this.quotedContext(message, userText, scope)
      : message.quote ? await this.inlineQuoteContext(message, userText) : "";
    const contextBlocks = [memoryBlock, quoteBlock].filter(Boolean).join("\n\n");
    const prompt = userText.startsWith("/skill:")
      ? `${userText} \n\n${contextBlocks}`
      : `${contextBlocks}\n\n用户消息：${userText || "请结合我引用的消息回答。"}`;
    let progress: Promise<void> | undefined;
    let cardId: string | undefined;
    let lastUpdate = 0;
    const inThread = scope.startsWith("topic:");
    const onProgress = (text: string) => {
      if (!shouldReply() || progress || Date.now() - lastUpdate < 1200) return;
      lastUpdate = Date.now();
      progress = (async () => {
        if (streamId && this.channel.indicateStream) {
          await this.channel.indicateStream(message.messageId, streamId, text, false);
        } else if (this.channel.updateReplyCard && text.length <= 3000) {
          cardId = await this.channel.updateReplyCard(message.messageId, text, cardId, inThread);
        }
      })().catch((error) => {
        console.warn("conversation_progress_failed", { messageId: message.messageId, error });
      }).finally(() => { progress = undefined; });
    };
    const turn = await this.agent.run({
      onProgress,
      deadlineAt,
      signal,
      scopeId: agentScopeId,
      channelPlatform: platform,
      sessionFile: binding.sessionFile,
      prompt,
      source,
      onToolFinished: this.recordActivity ? (name, failed, durationMs) => this.recordActivity?.({
        channel: platform, scope, reference: message.messageId, kind: "tool",
        operation: name, status: failed ? "failed" : "completed", durationMs,
      }) : undefined,
      history: platform === "feishu" ? this.historyReader(message, scope) : undefined,
    });

    // 运行中的追问由首条消息对应的活动任务统一回复
    if (turn.shouldReply === false) return;
    await this.conversations.writeBinding({
      scope,
      sessionId: turn.sessionId,
      sessionFile: turn.sessionFile,
      generation: binding.generation,
      updatedAt: new Date().toISOString(),
    });
    await progress;
    if (shouldReply()) {
      if (cardId && this.channel.updateReplyCard) {
        try {
          const text = turn.text.length <= 3000 ? turn.text : "处理完成，完整结果见后续回复。";
          if (this.channel.finalizeReplyCard) await this.channel.finalizeReplyCard(cardId, text);
          else await this.channel.updateReplyCard(message.messageId, text, cardId, inThread);
          if (turn.text.length <= 3000) return;
        } catch (error) {
          console.warn("conversation_final_card_failed", { messageId: message.messageId, error });
        }
      }
      await this.channel.reply(message.messageId, { kind: "answer", text: turn.text });
    }
  }

  /** 使用钉钉随消息提供的引用快照。 */
  private async inlineQuoteContext(message: IncomingMessage, request: string): Promise<string> {
    const quote = message.quote!;
    const text = [quote.text.slice(0, 24_000)];
    if (quote.attachment) {
      try {
        if (!this.channel.downloadAttachment) throw new Error("附件下载不可用");
        const { kind, key, name } = quote.attachment;
        const attachment = await this.channel.downloadAttachment(message.messageId, key);
        const filename = name ?? attachment.filename ?? (kind === "audio" ? "voice.opus" : "attachment");
        const content = kind === "audio"
          ? await transcribeAttachment(filename, attachment.data, this.transcription)
          : await readAttachmentText(filename, attachment.data);
        text.push(JSON.stringify({ filename, content }));
      } catch {
        text.push("[引用附件无法读取，可能已过期或格式不受支持]");
      }
    }
    if (quote.imageKeys?.length) {
      try {
        if (!this.agent.supportsImages || !this.channel.downloadImage) throw new Error("图片识别不可用");
        const images: DownloadedImage[] = [];
        for (const key of quote.imageKeys.slice(0, 4)) {
          images.push(await this.channel.downloadImage(message.messageId, key));
        }
        const imageRequest = request || "描述被引用的图片。";
        const observation = this.agent.analyzeImages
          ? await this.agent.analyzeImages(images, imageRequest)
          : (await Promise.all(images.map((image) => this.agent.analyzeImage(image, imageRequest)))).join("\n");
        text.push(observation);
        if (quote.imageKeys.length > images.length) text.push("[仅分析引用中的前 4 张图片]");
      } catch {
        text.push("[引用图片无法读取或分析]");
      }
    }
    return `<quoted_message message_id="${promptText(quote.messageId ?? "")}">\n${promptText(text.filter(Boolean).join("\n").slice(0, 48_000))}\n</quoted_message>`;
  }

  /** 飞书：沿 parent_id 读取最多十层引用。 */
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
        console.warn("failed to read quoted message", { messageId, error });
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
            console.warn("failed to analyze quoted image", { messageId: item.messageId, error });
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

  /** 飞书历史读取闭包。 */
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
      return { messages, hasMore: page.hasMore, pageToken: page.pageToken };
    };
  }

  /** 解析飞书 scope。 */
  private async resolveScope(message: IncomingMessage): Promise<string> {
    if (message.chatType === "p2p") return conversationScope(message);
    let mode = await this.conversations.readChatMode(message.chatId);
    if (!mode) {
      if (!this.channel.getChatMode) throw new Error("无法识别群类型");
      mode = await this.channel.getChatMode(message.chatId);
      await this.conversations.writeChatMode(message.chatId, mode);
    }
    return conversationScope(message, mode);
  }

  /** 企微 scope。 */
  /** 企微私聊与群聊使用独立 scope；首版不引入企业或租户维度。 */
  private resolveWecomScope(message: IncomingMessage): string {
    const botId = this.channelBotId;
    return wecomConversationScope(
      botId,
      message.chatType === "p2p" || message.chatType === "single" ? "single" : "group",
      message.chatId,
    );
  }

  /** 把当前消息转换成可追溯但不包含正文的记忆来源元数据。 */
  private memorySource(message: IncomingMessage, scope: string): MemorySource {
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