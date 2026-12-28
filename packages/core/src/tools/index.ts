/** 公共工具的装配入口，按执行场景合并当前渠道提供的工具。 */
import type { ChannelPlatform } from "../channels/channel.js";
import { createHash } from "node:crypto";
import type { SelectionRequests } from "../interaction/selection.js";
import type { MemoryStore } from "../memory/store.js";
import type { ScheduledJobService } from "../scheduled/service.js";
import { createReadPdfTool, createSendAttachmentTool } from "./attachment.js";
import { conversationHistoryTool } from "./conversation-history.js";
import { memoryTools } from "./memory.js";
import { scheduledTools } from "./scheduled.js";
import { createSelectionTool } from "./selection.js";
import type { ToolChannel, ToolDefinition, ToolFactory } from "./tool.js";
import { WorkspaceFiles } from "./workspace-files.js";

interface ToolServices {
  memory: MemoryStore;
  readOnly?: boolean;
  jobs: ScheduledJobService;
  selections: SelectionRequests;
  gateway: (platform: ChannelPlatform) => ToolChannel;
}

/** 每轮只装配当前渠道工具。定时回合由调度器负责投递，不能再主动发消息或等待点击。 */
export function createToolFactory({ memory, jobs, selections, gateway, readOnly }: ToolServices): ToolFactory {
  return (current, workspace, pdf) => {
    const request = current();
    const interactive = !request.scheduled;
    if (request.source.platform === "web") {
      const source = () => current().source;
      const tools: ToolDefinition[] = memoryTools(memory, source).filter(t => !readOnly || t.name !== "memory_write");
      if (interactive) tools.push(...scheduledTools(jobs, source));
      if (pdf) tools.push(createReadPdfTool(pdf.root, pdf.analyze));
      return tools;
    }
    const platform = request.source.platform;
    /** 校验排队期间的连接状态，工具装配后还要防止同一机器人换凭据。 */
    const activeChannel = (expected?: ToolChannel) => {
      current().signal?.throwIfAborted();
      const active = gateway(platform);
      if (request.isCurrent?.() === false || (expected && active !== expected)) {
        throw new Error("渠道连接已变更，请重新发起请求");
      }
      return active;
    };
    const channel = activeChannel();
    /** 飞书追问可能更新发送目标，执行工具时才读取最新上下文。 */
    const source = () => current().source;
    const tools: ToolDefinition[] = [
      ...memoryTools(memory, source).filter(tool => !readOnly || tool.name !== "memory_write"),
      ...channel.createTools({ source, workspace, interactive, readOnly }),
    ];
    if (request.history) {
      tools.push(conversationHistoryTool((params) => {
        const history = current().history;
        if (!history) throw new Error("当前会话不支持读取历史消息");
        return history(params);
      }));
    }
    if (interactive) {
      if (pdf) tools.push(createReadPdfTool(pdf.root, pdf.analyze));
      tools.push(...scheduledTools(jobs, source));
    }
    // 文件和单选工具有异步准备步骤，在实际投递时校验，其他工具在执行入口校验。
    const guarded = tools.map<ToolDefinition>((tool) => ({
      ...tool,
      /** 公共与渠道工具在模型实际调用时统一检查连接。 */
      async execute(id, params) {
        activeChannel(channel);
        return tool.execute(id, params);
      },
    }));
    if (!interactive) return guarded;
    const deliveries = new Map<string, Promise<unknown>>();
    guarded.push(createSendAttachmentTool(new WorkspaceFiles(workspace), (kind, name, data) => {
      const active = activeChannel(channel);
      const target = source();
      const key = JSON.stringify([target.scope, target.messageId, kind, name, createHash("sha256").update(data).digest("hex")]);
      const delivery = deliveries.get(key) ?? active.sendFile(target, kind, name, data);
      deliveries.set(key, delivery);
      return delivery;
    }));
    if (channel.sendSelection) {
      guarded.push(createSelectionTool(selections, current,
        (origin, card) => activeChannel(channel).sendSelection!(origin, card),
        channel.finishSelection ? (id, selected) => activeChannel(channel).finishSelection!(id, selected) : undefined));
    }
    return guarded;
  };
}
