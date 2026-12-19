import { defineTool, type ToolDefinition } from "./types.js";
import { Value } from "typebox/value";
import { Type } from "typebox";
import type { MemorySource } from "../memory/store.js";
import type { ScheduledJobService } from "../scheduled/service.js";
import { describeSchedule } from "../scheduled/schedule.js";

const scheduleSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("after"),
    delaySeconds: Type.Integer({ minimum: 1, maximum: 31_536_000 }),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("at"),
    at: Type.String({ minLength: 10, maxLength: 80 }),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("every"),
    intervalMinutes: Type.Integer({ minimum: 1, maximum: 525_600 }),
    firstRunAt: Type.Optional(Type.String({ minLength: 10, maxLength: 80 })),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("cron"),
    expression: Type.String({ minLength: 5, maxLength: 120 }),
    timezone: Type.String({ minLength: 1, maxLength: 80 }),
  }, { additionalProperties: false }),
]);

const scheduledTaskSchema = Type.Union([
  Type.Object({
    action: Type.Literal("create"),
    name: Type.String({ minLength: 1, maxLength: 80 }),
    instruction: Type.String({ minLength: 1, maxLength: 8_000 }),
    schedule: Type.Union([scheduleSchema, Type.String({ maxLength: 2048 })]),
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list") }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("pause"),
    jobId: Type.String({ minLength: 1, maxLength: 100 }),
  }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("resume"),
    jobId: Type.String({ minLength: 1, maxLength: 100 }),
  }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("delete"),
    jobId: Type.String({ minLength: 1, maxLength: 100 }),
  }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("run_now"),
    jobId: Type.String({ minLength: 1, maxLength: 100 }),
  }, { additionalProperties: false }),
]);

const text = (value: string, details?: unknown) => ({
  content: [{ type: "text" as const, text: value }],
  details,
});

/** 将模型参数交给任务业务服务，展示文本与权限规则分离。 */
export function scheduledTools(jobs: ScheduledJobService, source: () => MemorySource): ToolDefinition[] {
  return [
    defineTool({
      name: "scheduled_task",
      label: "管理定时任务",
      description: "用户要求未来执行或周期性执行时，确认任务名称、执行内容、时间规则及交付目标后调用 create，信息不全时先追问。一次性相对延迟（如 10 秒后）必须使用 schedule.kind=after；固定绝对时间使用 at；只有真正重复执行才使用 every 或 cron。也可 list、pause、resume、delete 或 run_now。需实际调用对应操作后才能确认任务已安排或变更。",
      parameters: scheduledTaskSchema,
      execute: async (_toolCallId, params) => {
        if (params.action === "create") {
          const schedule = typeof params.schedule === "string" ? JSON.parse(params.schedule) : params.schedule;
          if (!Value.Check(scheduleSchema, schedule)) throw new Error("定时计划格式无效");
          const job = await jobs.create({ ...params, schedule }, source());
          return text(`已创建定时任务：${job.name}\n任务 ID：${job.id}\n下次执行：${job.nextRunAt}`, { jobId: job.id });
        }
        if (params.action === "list") {
          const items = await jobs.list(source());
          return text(items.length ? items.map((job) => [
            `${job.enabled ? "启用" : "已停用"}｜${job.name}`,
            `ID: ${job.id}`,
            `计划: ${describeSchedule(job.schedule)}`,
            ...(job.enabled ? [`下次执行: ${job.nextRunAt}`] : []),
          ].join("\n")).join("\n\n") : "当前会话没有定时任务。", { count: items.length });
        }
        const job = await jobs.mutate(params.action, params.jobId, source());
        if (params.action === "delete") return text(`已删除定时任务：${job.name}`);
        const label = { pause: "暂停", resume: "恢复", run_now: "立即执行" }[params.action];
        return text(`${label}成功：${job.name}${job.enabled ? `\n下次执行：${job.nextRunAt}` : ""}`, { jobId: job.id });
      },
    }),
    defineTool({
      name: "scheduled_result",
      label: "读取定时任务结果",
      description: "根据运行 ID 或飞书结果消息 ID 读取定时任务的完整结果，用于继续讨论已推送的结果。",
      parameters: Type.Object({
        runId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      }, { additionalProperties: false }),
      execute: async (_toolCallId, params) => {
        const run = await jobs.result(params, source());
        return text(run.result ?? run.error ?? `任务当前状态：${run.status}`, { runId: run.id, status: run.status });
      },
    }),
  ];
}
