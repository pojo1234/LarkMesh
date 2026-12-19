import type { MemorySource, MemoryStore } from "../memory/store.js";
import type { ScheduledJobService } from "../scheduled/service.js";
import { conversationHistoryTool } from "./conversation-history.js";
import { memoryTools } from "./memory.js";
import { scheduledTools } from "./scheduled.js";
import type { ToolDefinition, ToolFactory } from "./types.js";

/** 在装配入口组合能力，Agent 后端只接收工具，不认识具体业务服务。 */
export function createToolFactory(
  memory: MemoryStore,
  jobs: ScheduledJobService,
  feishuTools: ToolDefinition[],
  wecomToolFactory: ((source: () => MemorySource) => ToolDefinition[]) | undefined = undefined,
  attachmentTool?: (source: () => MemorySource) => ToolDefinition,
): ToolFactory {
  return (current) => {
    // 记忆与定时任务是跨渠道能力；通道历史和飞书资源只在对应渠道回合暴露。
    const request = current();
    const isWecom = request.channelPlatform === "wecom";
    const isFeishu = request.channelPlatform === "feishu";
    return [
      ...(attachmentTool && request.allowScheduling !== false ? [attachmentTool(() => current().source)] : []),
      ...memoryTools(memory, () => current().source),
      ...(request.history && isFeishu ? [conversationHistoryTool((historyRequest) => {
        const history = current().history;
        if (!history) throw new Error("当前会话不支持读取历史消息");
        return history(historyRequest);
      })] : []),
      ...(request.allowScheduling === false ? [] : scheduledTools(jobs, () => current().source)),
      ...(isWecom && request.allowScheduling !== false && wecomToolFactory
        ? wecomToolFactory(() => current().source)
        : isFeishu ? feishuTools : []),
    ];
  };
}
