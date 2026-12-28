/** 为当前消息准备记忆、附件、引用与按需读取的会话历史。 */
import type { Config } from "../config.js";
import type { ConversationHistoryReader, IncomingFile } from "../agent/runtime.js";
import { conversationPolicy, scopeKind, topicId, type Channel, type HistoryMessage, type IncomingMessage, type MessageFile } from "../channels/channel.js";
import { formatMemory, type MemoryStore } from "../memory/store.js";
import type { ScheduledRepository } from "../scheduled/store.js";
import { transcribeAttachment } from "./attachments.js";

const MAX_QUOTE_DEPTH = 10;

/** 转义引用中的标记字符，防止正文改变上下文分段。 */
const promptText = (value: string): string => value
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll("\"", "&quot;");

/** 可直接向用户反馈的输入问题，不触发事件重试。 */
export class InputError extends Error {}

/** 只准备本轮输入，附件原样交给运行时，在线文档由工具读取。 */
export class MessageContext {
  /** 使用当前渠道读取引用和资源，按配置提供语音转写。 */
  constructor(
    private readonly channel: Channel,
    private readonly memory: MemoryStore,
    private readonly scheduled: ScheduledRepository,
    private readonly transcription?: Config["transcription"],
  ) {}

  /** 合并本轮消息、直接附件和引用，保留 Pi 指令在首行。 */
  async prepare(message: IncomingMessage, scope: string) {
    const attachments: IncomingFile[] = [];
    let userText = message.text;
    const { messageId, messageType, attachmentKey, attachmentName } = message;
    if (messageType === "audio" && message.transcript) {
      userText = message.transcript;
    } else if (messageType === "file" || messageType === "audio") {
      try {
        const content = await this.attachment(attachments, messageId, attachmentKey, attachmentName, messageType);
        userText = messageType === "audio" ? content : userText || "请处理附件。";
      } catch (error) {
        throw new InputError(error instanceof Error ? error.message : "附件处理失败。");
      }
    }
    const keys = message.imageKeys ?? [];
    if (messageType === "image" && !keys.length) throw new InputError("图片消息缺少 image_key");
    if (keys.length > 6) throw new InputError("单条消息最多分析 6 张图片");
    if (message.files?.length) {
      await this.downloadFiles(attachments, messageId, message.files, false);
      userText ||= "请处理附件。";
    }
    if (keys.length) {
      for (const key of keys) {
        if (!key) throw new InputError("图片消息缺少 image_key");
        await this.image(attachments, messageId, key);
      }
      userText ||= "请描述图片内容。";
    }

    const memoryBlock = conversationPolicy[this.channel.platform].autoMemory ? await this.memoryBlock(userText, scope, message.senderOpenId) : "";
    const quoteBlock = message.quote
      ? await this.inlineQuoteContext(message, attachments)
      : await this.quotedContext(message, attachments, scope);
    // 文件清单由运行时在落盘后加入。显式标记空清单，避免把上轮路径当作本轮附件。
    const emptyFiles = this.channel.platform === "feishu" && !attachments.length ? '<chat_attachments count="0" />' : "";
    const contextBlocks = [memoryBlock, quoteBlock, emptyFiles].filter(Boolean).join("\n\n");
    const prompt = userText.startsWith("/skill:")
      ? `${userText} \n\n${contextBlocks}`
      : `${contextBlocks}\n\n用户消息：${userText || "请结合我引用的消息回答。"}`;
    return { prompt, attachments, history: this.historyReader(message, scope) };
  }

  /** 不把下载鉴权错误或文件键暴露到聊天里，也不拿缺件的输入继续问答。 */
  private async downloadFiles(files: IncomingFile[], id: string, resources: MessageFile[], quoted: boolean) {
    try {
      for (const { key, name } of resources) await this.attachment(files, id, key, name, "file", quoted);
    } catch {
      throw new InputError(quoted
        ? "引用附件读取失败，请确认文件可访问且格式和大小受支持后重新上传。"
        : "附件读取失败，请确认文件可访问且格式和大小受支持后重新上传。");
    }
  }

  /** 只注入相关共享记忆，不包含原始会话标识。 */
  private async memoryBlock(query: string, scope: string, senderOpenId: string) {
    const memories = await this.memory.search(query, 8, { scope, senderOpenId, platform: this.channel.platform });
    const text = memories.map(formatMemory).join("\n\n") || "（未检索到相关共享记忆）";
    return `<shared_memory>\n${text}\n</shared_memory>`;
  }

  /** 原消息和引用使用各自的资源键，只有语音需要在这里转写。 */
  private async attachment(files: IncomingFile[], id: string, key: string | undefined, name: string | undefined,
    kind: "file" | "audio", quoted = false): Promise<string> {
    if (!key || !this.channel.downloadAttachment) throw new Error("消息缺少可下载的附件");
    const { data, filename } = await this.channel.downloadAttachment(id, key);
    if (kind === "audio") return transcribeAttachment(name ?? filename ?? "voice.opus", data, this.transcription);
    files.push({ name: name ?? filename ?? "attachment", data, quoted });
    return quoted ? "[引用附件]" : "";
  }

  /** 引用图片失效可以降级成文字提示，当前消息的图片下载失败则停止处理。 */
  private async image(files: IncomingFile[], id: string, key: string, quoted = false): Promise<string> {
    try {
      if (!this.channel.downloadImage) throw new Error("图片下载能力未配置");
      const { data, mimeType } = await this.channel.downloadImage(id, key);
      files.push({ name: `image.${mimeType.split("/")[1] || "jpg"}`, data, quoted });
      return "[引用图片]";
    } catch (error) {
      if (quoted) return "[引用图片下载失败]";
      throw error;
    }
  }

  /** 保持引用图片顺序，飞书每层只取首图，内联引用最多四张。 */
  private async quotedImages(files: IncomingFile[], id: string, keys: string[] = [], limit = 1) {
    const labels = [];
    for (const key of keys.slice(0, limit)) labels.push(await this.image(files, id, key, true));
    return labels.join("\n");
  }

  /** 使用企微或钉钉随消息提供的引用快照。 */
  private async inlineQuoteContext(message: IncomingMessage, attachments: IncomingFile[]): Promise<string> {
    const quote = message.quote!;
    const text = [quote.text.slice(0, 24_000)];
    if (quote.attachment) {
      try {
        const { key, name, kind } = quote.attachment;
        text.push(await this.attachment(attachments, message.messageId, key, name, kind, true));
      } catch {
        text.push("[引用附件无法读取，可能已过期]");
      }
    }
    text.push(await this.quotedImages(attachments, message.messageId, quote.imageKeys, 4));
    if ((quote.imageKeys?.length ?? 0) > 4) text.push("[仅提供前 4 张引用图片]");
    return `<quoted_message message_id="${promptText(quote.messageId ?? "")}">\n${promptText(text.filter(Boolean).join("\n").slice(0, 48_000))}\n</quoted_message>`;
  }

  /** 飞书：沿 parent_id 读取最多十层引用。 */
  private async quotedContext(message: IncomingMessage, attachments: IncomingFile[], scope: string): Promise<string> {
    if (!message.parentId) return "";
    if (!this.channel.getMessage) return "<quoted_messages unavailable=\"true\" />";

    const quoted: string[] = [];
    const seen = new Set<string>();
    const topic = scopeKind(scope) === "topic";
    let messageId: string | undefined = message.parentId;
    for (let depth = 0; messageId && depth < MAX_QUOTE_DEPTH && !seen.has(messageId); depth += 1) {
      // 话题内普通回帖也指向根消息。只有用户直接回复根消息时才把它作为引用。
      if (topic && depth > 0 && messageId === message.rootId) break;
      const relation = depth === 0 ? "direct" : "ancestor";
      seen.add(messageId);
      const run = await this.scheduled.readDeliveredRun(this.channel.platform, messageId, scope);
      if (run) {
        quoted.push([
          `<quoted_scheduled_result relation="${relation}" message_id="${promptText(messageId)}" job_id="${promptText(run.jobId)}" run_id="${promptText(run.id)}">`,
          promptText(run.result ?? run.error ?? "[定时任务结果不可用]"),
          "</quoted_scheduled_result>",
        ].join("\n"));
        break;
      }
      let item: HistoryMessage | undefined;
      try {
        item = await this.channel.getMessage(messageId);
      } catch (error) {
        console.warn("failed to read quoted message", { messageId, error });
        quoted.push("<quoted_message unavailable=\"true\" />");
        break;
      }
      if (!item || item.deleted || (item.chatId && item.chatId !== message.chatId)) break;
      if (topic && item.threadId && message.threadId && item.threadId !== message.threadId) break;

      const imageLabel = await this.quotedImages(attachments, item.messageId, item.imageKeys);
      // 只下载直接引用的文件，避免沿引用链批量拉取历史附件。
      let attachmentText = "";
      if (depth === 0) {
        const resources = item.messageType === "file"
          ? [{ key: item.attachmentKey ?? "", name: item.attachmentName }] : item.files;
        if (resources?.length) {
          await this.downloadFiles(attachments, item.messageId, resources, true);
          attachmentText = "[引用附件]";
        }
      }
      const body = [item.text, imageLabel, attachmentText].filter(Boolean).join("\n");
      quoted.push([
        `<quoted_message relation="${relation}" message_id="${promptText(item.messageId)}" sender="${promptText(item.senderName ?? item.senderId ?? "unknown")}" type="${promptText(item.messageType)}"${item.createTime ? ` create_time="${promptText(item.createTime)}"` : ""}>`,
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
    const threadId = scopeKind(scope) === "topic" ? topicId(message) : undefined;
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
}
