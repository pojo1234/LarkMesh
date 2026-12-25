/** 独立于渠道和传输协议的调试输入、事件和只读计划工具。 */
import { Type } from "typebox";
import { scheduleSchema } from "../tools/scheduled.js";
import { nextRun } from "../scheduled/schedule.js";
import { defineTool } from "../tools/tool.js";

export interface ChatInput {
  prompt: string;
  history: { question: string; answer: string }[];
  file?: { name: string; data: Buffer; mime: string };
}
export type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "tool"; name: string; id: string; failed?: boolean; elapsed?: number; hits?: number; preview?: string[] }
  | { type: "done"; text: string; tokens: number };
export type ChatRunner = (input: ChatInput, signal: AbortSignal, send: (event: ChatEvent) => void) => Promise<void>;

/** 与真实调度器使用相同计划校验和时区算法，不接触任务仓库。 */
export const previewTool = defineTool({
  name: "schedule_preview", label: "定时任务预览",
  description: "模拟定时任务，计算最多三个执行时间。不会创建任务或投递消息。cron 使用五段表达式和 IANA 时区。",
  parameters: Type.Object({ schedule: scheduleSchema }),
  async execute(_id, { schedule }) {
    const preview: string[] = [];
    let cursor = new Date();
    if (schedule.kind === "after") preview.push(new Date(cursor.getTime() + schedule.delaySeconds * 1000).toISOString());
    else for (let i = 0; i < 3; i++) {
      const next = nextRun(schedule, cursor);
      if (!next) break;
      preview.push(next.toISOString());
      cursor = next;
    }
    if (!preview.length) throw new Error("执行时间必须在未来");
    return { content: [{ type: "text" as const, text: "仅预览，未创建：" + preview.join("、") }], details: { preview } };
  },
});
