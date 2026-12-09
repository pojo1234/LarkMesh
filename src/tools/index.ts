import type { MemoryStore } from "../memory/store.js";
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
): ToolFactory {
  return (current) => [
    ...memoryTools(memory, () => current().source),
    ...(current().history ? [conversationHistoryTool((request) => {
      const history = current().history;
      if (!history) throw new Error("当前飞书会话不支持读取历史消息");
      return history(request);
    })] : []),
    ...(current().allowScheduling === false ? [] : scheduledTools(jobs, () => current().source)),
    ...feishuTools,
  ];
}
