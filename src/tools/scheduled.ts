/** 将定时计划管理和结果查询映射到模型工具，授权由任务服务检查。 */
import type { MessageSource } from "../channels/channel.js";
import { defineTool, type ToolDefinition } from "./tool.js";
import { Value } from "typebox/value";
import { Type } from "typebox";
import type { ScheduledJobService } from "../scheduled/service.js";
import { describeSchedule } from "../scheduled/schedule.js";

export const scheduleSchema = Type.Union([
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

const createFields = {
  name: Type.String({ minLength: 1, maxLength: 80 }),
  instruction: Type.String({ minLength: 1, maxLength: 8_000 }),
  schedule: Type.Union([scheduleSchema, Type.String({ maxLength: 2048 })]),
};
const actions = ["pause", "resume", "delete", "run_now"] as const;
const jobId = Type.String({ minLength: 1, maxLength: 100, description: "使用 list 返回的任务 ID" });
// 在根节点列出所有动作和字段，兼容只读取 properties 的模型。分支仍严格约束每种操作。
const scheduledTaskSchema = Type.Union([
  Type.Object({
    action: Type.Literal("create"),
    ...createFields,
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list") }, { additionalProperties: false }),
  Type.Object({
    action: Type.Enum(actions),
    jobId,
  }, { additionalProperties: false }),
], {
  type: "object", required: ["action"], additionalProperties: false,
  properties: { action: Type.String({ enum: ["create", "list", ...actions] }), ...createFields, jobId },
});

/** 同时返回模型可读的状态和可追踪的任务标识。 */
const text = (value: string, details?: unknown) => ({
  content: [{ type: "text" as const, text: value }],
  details,
});

/** 精确命令直接走任务服务。只解析当前会话可见的任务，重名时必须使用 ID。 */
export async function scheduledCommand(jobs: ScheduledJobService, source: MessageSource, command: string) {
  const [, verb = "list", target] = /^\/tasks(?:\s+(\S+)(?:\s+(.+))?)?$/.exec(command.trim()) ?? ["", "invalid"];
  const action = actions.find((item) => item === verb);
  if (verb === "list" && !target) {
    const items = await jobs.list(source);
    return items.map((item) => `${item.name}（${item.enabled ? "启用" : "停用"}） ${item.id}`).join("\n") || "当前会话没有定时任务。";
  }
  if (!action || !target) return "用法：/tasks 或 /tasks pause|resume|run_now|delete 任务ID或完整名称";
  const items = await jobs.list(source);
  const byId = items.find((item) => item.id === target);
  const matches = byId ? [byId] : items.filter((item) => item.name === target);
  if (!matches.length) return "当前会话没有匹配的任务，请用 /tasks 核对。";
  if (matches.length > 1) return "任务名称重复，请用 /tasks 查询并指定任务 ID。";
  const job = matches[0]!;
  if (!source.senderOpenId || job.creatorOpenId !== source.senderOpenId) return "只能操作自己创建的定时任务。";
  await jobs.mutate(action, job.id, source);
  const label = { pause: "已暂停", resume: "已恢复", run_now: "已安排立即执行", delete: "已删除" }[action];
  return `${label}：${job.name}`;
}

/** 将模型参数交给任务业务服务，展示文本与权限规则分离。 */
export function scheduledTools(jobs: ScheduledJobService, source: () => MessageSource): ToolDefinition[] {
  // 工具实例只在本轮存活。先缓存进行中的写入，避免并行调用各自生成一个任务 ID。
  const writes = new Map<string, ReturnType<ScheduledJobService["create"]>>();
  return [
    defineTool({
      name: "scheduled_task",
      label: "管理定时任务",
      description: '管理当前会话定时任务。查询用 {"action":"list"}。查到 ID 后直接用 {"action":"delete","jobId":"任务ID"} 删除，暂停换成 pause，恢复 resume，立即执行 run_now。每项操作只调用一次，以对应操作返回为准。创建用 action=create 加 name、instruction、schedule，信息不全先追问。相对延迟用 after 和 delaySeconds，绝对时间用 at，周期用 every 或 cron。',
      parameters: scheduledTaskSchema,
      /** 将创建、列表和变更操作交给同一个任务服务校验。 */
      execute: async (_toolCallId, params) => {
        const current = source();
        const origin = [current.scope, current.messageId, current.senderOpenId];
        if (params.action === "create") {
          const schedule = typeof params.schedule === "string" ? JSON.parse(params.schedule) : params.schedule;
          if (!Value.Check(scheduleSchema, schedule)) throw new Error("定时计划格式无效");
          const key = JSON.stringify([...origin, "create", params.name.trim(), JSON.stringify(schedule, Object.keys(schedule).sort())]);
          const pending = writes.get(key) ?? jobs.create({ ...params, schedule }, current);
          writes.set(key, pending);
          const job = await pending;
          if (job.instruction !== params.instruction.trim()) throw new Error(`本条消息中同名同时间的任务已创建，未追加不同内容。请核对任务 ID：${job.id}`);
          return text(`已创建定时任务：${job.name}\n任务 ID：${job.id}\n下次执行：${job.nextRunAt}`, { jobId: job.id });
        }
        if (params.action === "list") {
          const items = await jobs.list(current);
          return text(items.length ? items.map((job) => [
            `${job.enabled ? "启用" : job.schedule.kind === "at" ? "已停用" : "暂停"}｜${job.name}`,
            `ID: ${job.id}`,
            `计划: ${describeSchedule(job.schedule)}`,
            ...(job.enabled ? [`下次执行: ${job.nextRunAt}`] : []),
          ].join("\n")).join("\n\n") : "当前会话没有定时任务。", { count: items.length });
        }
        const key = JSON.stringify([...origin, params.action, params.jobId]);
        // 暂停和恢复可交替执行，状态改变后不能复用相反动作的旧回执。
        for (const other of ["pause", "resume"]) {
          if (other !== params.action) writes.delete(JSON.stringify([...origin, other, params.jobId]));
        }
        const pending = writes.get(key) ?? jobs.mutate(params.action, params.jobId, current);
        writes.set(key, pending);
        const job = await pending;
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
      /** 按运行或消息标识查找结果，访问范围由任务服务判断。 */
      execute: async (_toolCallId, params) => {
        const run = await jobs.result(params, source());
        return text(run.result ?? run.error ?? `任务当前状态：${run.status}`, { runId: run.id, status: run.status });
      },
    }),
  ];
}
