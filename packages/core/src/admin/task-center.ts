/** 本机任务管理。新增只投递到本机 Web 会话，编辑、复制和重试始终使用数据库中的原目标。 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Activity } from "../activity.js";
import { ConfigError } from "../config.js";
import { initialNextRun, nextRun } from "../scheduled/schedule.js";
import { ScheduledConflictError, type ScheduledJobService } from "../scheduled/service.js";
import type { ScheduledTaskScheduler } from "../scheduled/scheduler.js";
import type { PostgresScheduledStore } from "../scheduled/store.js";
import type { ScheduleDefinition, ScheduledJob } from "../scheduled/types.js";
import { WriteQueue } from "../storage.js";
import { webSource, type WebChat } from "./web-chat.js";

const date = z.iso.datetime({ offset: true });
const scheduleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("at"), at: date }),
  z.strictObject({
    kind: z.literal("every"),
    intervalMinutes: z.number().int().min(1).max(525600),
    firstRunAt: date.optional(),
  }),
  z.strictObject({
    kind: z.literal("cron"),
    expression: z
      .string()
      .trim()
      .max(256)
      .regex(/^\S+(?:\s+\S+){4}$/),
    timezone: z.string().trim().min(1).max(80),
  }),
]);
const fields = {
  name: z.string().trim().min(1).max(80),
  instruction: z.string().trim().min(1).max(8000),
  schedule: scheduleSchema,
  enabled: z.boolean(),
};
// PostgreSQL 的 UUID 比较不区分大小写，重试幂等键使用同一规范写法。
const id = z.uuid().toLowerCase();
const version = { id, updatedAt: date };
const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("targets") }),
  z.strictObject({ action: z.literal("timeline"), id }),
  z.strictObject({ action: z.literal("preview"), schedule: scheduleSchema }),
  z.strictObject({ action: z.literal("create"), ...fields, threadId: id.optional() }),
  z.strictObject({ action: z.literal("edit"), ...version, ...fields }),
  z.strictObject({ action: z.literal("copy"), ...version, ...fields }),
  z.strictObject({ action: z.literal("retry"), ...version, runId: id }),
  z.strictObject({ action: z.enum(["pause", "resume", "run_now"]), ...version }),
]);

type Chat = Pick<WebChat, "create" | "isRunning" | "exists" | "change" | "list">;
type Action = "pause" | "resume" | "run_now";

function upcoming(schedule: ScheduleDefinition) {
  try {
    const times = [initialNextRun(schedule)];
    for (let i = 1; i < 3; i++) {
      const next = nextRun(schedule, times[i - 1]!);
      if (!next) break;
      times.push(next);
    }
    return times.map((time) => time.toISOString());
  } catch {
    throw new ConfigError(schedule.kind === "at" ? "执行时间必须晚于现在" : "请检查计划、时区与执行时间");
  }
}

export class TaskCenter {
  private queue = new WriteQueue();
  scheduler?: Pick<ScheduledTaskScheduler, "retry">;

  constructor(
    private store: PostgresScheduledStore,
    private service: ScheduledJobService,
    private web: Chat,
    private record: (event: Activity) => void,
  ) {}

  /** 管理页面的新建、恢复与会话删除串行执行，防止在停用和移除之间插入新计划。 */
  deleteThread(threadId: string) {
    return this.queue.run("jobs", async () => {
      if (this.web.isRunning(threadId)) throw new ConfigError("对话正在执行，请先停止或等待完成");
      this.checkWeb(threadId);
      await this.store.pauseWebJobs(threadId);
      await this.web.change(threadId, "delete", "");
    });
  }

  private checkWeb(threadId: string, scope = "web:" + threadId) {
    if (!this.web.exists(threadId, scope)) throw new ConfigError("原会话已移除，请选择其他会话新建任务");
  }

  private checkTarget(job: ScheduledJob) {
    if (job.delivery.channel === "web") this.checkWeb(job.delivery.chatId, job.delivery.scope);
  }

  private async read(id: string, updatedAt: string) {
    const current = await this.store.readJob(id);
    if (!current || current.updatedAt !== updatedAt) throw new ScheduledConflictError();
    return current;
  }

  private report(job: ScheduledJob, operation: string) {
    this.record({
      channel: job.delivery.channel,
      scope: job.delivery.scope,
      reference: job.id,
      operation,
      kind: "admin",
      status: "completed",
    });
    return job;
  }

  action(job: ScheduledJob, action: Action) {
    return this.queue.run("jobs", async () => this.mutate(await this.read(job.id, job.updatedAt), action));
  }

  private async mutate(job: ScheduledJob, action: Action) {
    if (action !== "pause") this.checkTarget(job);
    if (action === "resume") upcoming(job.schedule);
    return this.service.mutateAsAdmin(action, job);
  }

  async request(body: Record<string, unknown>) {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ConfigError("请检查任务名称、执行指令、投递会话和计划格式。Cron 需填写五段表达式。");
    const data = parsed.data;
    if (data.action === "targets") {
      return this.web.list().map((thread) => ({
        id: thread.id,
        title: (thread.title || thread.turns[0]?.question || "新对话").slice(0, 64),
      }));
    }
    if (data.action === "timeline") return this.store.timeline(data.id);
    if (data.action === "preview") return upcoming(data.schedule);

    return this.queue.run("jobs", async () => {
      if (data.action === "create") {
        const nextRunAt = upcoming(data.schedule)[0]!;
        const threadId = data.threadId ?? (await this.web.create(data.name));
        this.checkWeb(threadId);
        const source = webSource(threadId);
        const now = new Date().toISOString();
        const job: ScheduledJob = {
          id: randomUUID(),
          name: data.name,
          instruction: data.instruction,
          schedule: data.schedule,
          enabled: data.enabled,
          nextRunAt,
          createdAt: now,
          updatedAt: now,
          creatorOpenId: source.senderOpenId!,
          delivery: { channel: "web", chatId: source.chatId, scope: source.scope },
        };
        await this.store.insertJob(job);
        return this.report(job, "task_create");
      }

      const current = await this.read(data.id, data.updatedAt);
      if (data.action === "retry") {
        this.checkTarget(current);
        if (!(await this.scheduler?.retry(current, data.runId))) {
          throw new ConfigError("无法重试。请检查调度器、原渠道或执行记录，确认没有在途任务且本次失败尚未重试。");
        }
        return this.report(current, "task_retry");
      }
      if (data.action === "copy" || data.action === "edit") {
        this.checkTarget(current);
        const { name, instruction, schedule, enabled } = data;
        const nextRunAt = upcoming(schedule)[0]!;
        const now = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
        const job = { ...current, name, instruction, schedule, enabled, nextRunAt, updatedAt: now };
        if (data.action === "copy") {
          job.id = randomUUID();
          job.createdAt = now;
          await this.store.insertJob(job);
          return this.report(job, "task_copy");
        }
        if (!(await this.store.editJob(job, current.updatedAt))) throw new ScheduledConflictError();
        return this.report(job, "task_edit");
      }
      return this.report(await this.mutate(current, data.action), data.action);
    });
  }
}
