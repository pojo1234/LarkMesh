import { join } from "node:path";
import type { AgentRuntime } from "./agent.js";
import { conversationScope, type DownloadedImage, type IncomingMessage } from "./feishu.js";
import { MemoryStore } from "./memory.js";
import { atomicWrite, claimMessage, readJson, releaseMessage, stableId, type DataPaths } from "./storage.js";

interface Binding {
  scope: string;
  sessionId: string;
  sessionFile?: string;
  generation: number;
  updatedAt: string;
}

interface MessageReply {
  reply(messageId: string, text: string): Promise<void>;
  downloadImage?(messageId: string, imageKey: string): Promise<DownloadedImage>;
}

export class MessageService {
  private readonly memory: MemoryStore;

  constructor(
    private readonly paths: DataPaths,
    private readonly agent: AgentRuntime,
    private readonly feishu: MessageReply,
  ) {
    this.memory = new MemoryStore(paths.memory);
  }

  async handle(message: IncomingMessage): Promise<void> {
    if (!(await claimMessage(this.paths.dedup, message.messageId))) return;
    try {
      await this.process(message);
    } catch (error) {
      await releaseMessage(this.paths.dedup, message.messageId);
      try {
        await this.feishu.reply(message.messageId, "处理失败，请稍后重试；如果持续失败请联系维护人员。 ");
      } catch (replyError) {
        console.error("failed to send Feishu error reply", replyError);
      }
      throw error;
    }
  }

  private async process(message: IncomingMessage): Promise<void> {
    if (message.senderType !== "user" || !message.addressed) return;
    const scope = conversationScope(message);
    const id = stableId(scope);

    if (message.text === "/help") {
      await this.feishu.reply(
        message.messageId,
        [
          "小本当前支持：",
          "- 直接发送问题",
          "- 发送图片进行识别和问题分析",
          "- /new 开启新会话",
          "- /remember 内容 写入共享记忆",
          "- /memories [关键词] 查询共享记忆",
          "- /skill:issue-analysis 问题 使用标准排查 Skill",
        ].join("\n"),
      );
      return;
    }

    if (message.text === "/new") {
      const current = await this.readBinding(id);
      await this.writeBinding(id, {
        scope,
        sessionId: "pending",
        generation: (current?.generation ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      });
      await this.feishu.reply(message.messageId, "已开启新会话。共享业务记忆仍会保留。 ");
      return;
    }

    if (message.text.startsWith("/remember ")) {
      const memory = await this.memory.remember(message.text.slice(10), message.messageId);
      await this.feishu.reply(message.messageId, `已写入共享记忆：${memory.title}\nID: ${memory.id}`);
      return;
    }

    if (message.text === "/memories" || message.text.startsWith("/memories ")) {
      const results = await this.memory.search(message.text.slice(10));
      const response = results.length
        ? results.map((item) => `- ${item.title} (${item.id})`).join("\n")
        : "没有找到相关共享记忆。";
      await this.feishu.reply(message.messageId, response);
      return;
    }

    if (!new Set(["text", "post", "image"]).has(message.messageType)) {
      await this.feishu.reply(message.messageId, "暂时只支持文字和图片消息。发送 /help 查看用法。");
      return;
    }

    if (["text", "post"].includes(message.messageType) && !message.text && !message.imageKey) return;

    let userText = message.text;
    if (message.messageType === "image" || message.imageKey) {
      if (!message.imageKey) throw new Error("图片消息缺少 image_key");
      if (!this.agent.supportsImages) {
        await this.feishu.reply(message.messageId, "当前 Runtime 模型尚未启用图片识别能力。");
        return;
      }
      if (!this.feishu.downloadImage) throw new Error("飞书图片下载能力未配置");
      await this.feishu.reply(message.messageId, "收到图片，正在识别和分析…");
      const image = await this.feishu.downloadImage(message.messageId, message.imageKey);
      const request = userText || "请识别图片内容，并判断其中可见的问题。";
      const observation = await this.agent.analyzeImage(image, request);
      userText = `${request}\n\n<image_observation>\n${observation}\n</image_observation>`;
    } else {
      await this.feishu.reply(message.messageId, "收到，正在处理…");
    }

    const binding = await this.readBinding(id);
    const memories = await this.memory.search(userText);
    const memoryContext = memories.length
      ? memories.map((item) => `- [${item.id}] ${item.body}`).join("\n")
      : "（未检索到相关共享记忆）";
    const memoryBlock = `<shared_memory>\n${memoryContext}\n</shared_memory>`;
    const prompt = userText.startsWith("/skill:")
      ? `${userText} \n\n${memoryBlock}`
      : `${memoryBlock}\n\n用户消息：${userText}`;
    const turn = await this.agent.run(id, binding?.sessionFile, prompt);
    await this.writeBinding(id, {
      scope,
      sessionId: turn.sessionId,
      sessionFile: turn.sessionFile,
      generation: binding?.generation ?? 0,
      updatedAt: new Date().toISOString(),
    });
    await this.feishu.reply(message.messageId, turn.text);
  }

  private bindingPath(id: string): string {
    return join(this.paths.bindings, `${id}.json`);
  }

  private readBinding(id: string): Promise<Binding | undefined> {
    return readJson<Binding>(this.bindingPath(id));
  }

  private writeBinding(id: string, binding: Binding): Promise<void> {
    return atomicWrite(this.bindingPath(id), JSON.stringify(binding, null, 2));
  }
}
