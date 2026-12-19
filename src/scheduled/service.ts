import type { MemorySource } from "../memory/store.js";
import { initialNextRun, nextRun } from "./schedule.js";
import type { ScheduledRepository } from "./store.js";
import type { ScheduleDefinition, ScheduledJob } from "./types.js";

type CreateScheduleDefinition = ScheduleDefinition | { kind: "after"; delaySeconds: number };

export class ScheduledConflictError extends Error {
  constructor() { super("任务状态已经改变，请刷新后重试。"); }
}

/** 管理定时任务定义；信息不完整时由模型先追问，参数明确后直接创建。 */
export class ScheduledJobService {
  constructor(private readonly store: ScheduledRepository) {}

  /** 验证当前操作者是否可读取运行结果，避免工具与存储访问规则耦合。 */
  async result(params: { runId?: string; messageId?: string }, current: MemorySource) {
    if (!params.runId && !params.messageId) throw new Error("runId 和 messageId 至少提供一个");
    const delivery = params.messageId ? await this.store.readDelivery(params.messageId) : undefined;
    const run = await this.store.readRun(params.runId ?? delivery?.runId ?? "");
    if (!run) throw new Error("没有找到定时任务运行记录");
    const job = await this.store.readJob(run.jobId);
    if (!job || (job.delivery.scope !== current.scope && job.creatorOpenId !== current.senderOpenId)) {
      throw new Error("无权读取该定时任务结果");
    }
    return run;
  }

  /** 基于执行时刻计算相对延迟，并绑定创建者和当前会话作为默认投递目标。 */
  /** 创建任务时保留当前渠道和来源Scope，使定时交付只回到创建会话。 */
  async create(
    params: { name: string; instruction: string; schedule: CreateScheduleDefinition },
    current: MemorySource,
  ) {
    if (!current.senderOpenId) throw new Error("当前消息缺少创建者身份");
    const now = new Date();
    // 相对时间由 Runtime 基于工具执行时刻计算，避免模型猜测当前时间和时区。
    const schedule: ScheduleDefinition = params.schedule.kind === "after"
      ? { kind: "at", at: new Date(now.getTime() + params.schedule.delaySeconds * 1_000).toISOString() }
      : params.schedule;
    const job: ScheduledJob = {
      id: this.store.newId(),
      name: params.name.trim(),
      instruction: params.instruction.trim(),
      schedule,
      creatorOpenId: current.senderOpenId,
      delivery: {
        channel: current.platform,
        chatId: current.chatId,
        scope: current.scope,
        threadId: current.threadId,
        rootMessageId: current.scope.startsWith("topic:")
          ? current.rootId ?? current.messageId
          : undefined,
      },
      enabled: true,
      nextRunAt: initialNextRun(schedule, now).toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    await this.store.writeJob(job);
    return job;
  }

  /** 只列出当前会话中的任务，按下次执行时间排序。 */
  async list(current: MemorySource) {
    const jobs = (await this.store.listJobs())
      .filter((job) => job.delivery.channel === current.platform && job.delivery.scope === current.scope)
      .sort((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));
    return jobs;
  }

  /** 任务变更统一检查创建者身份，避免 Tool 与其他入口各自维护权限规则。 */
  async mutate(
    action: "pause" | "resume" | "delete" | "run_now",
    jobId: string,
    current: MemorySource,
  ) {
    const job = await this.store.readJob(jobId);
    if (!job) throw new Error("定时任务不存在");
    if (job.delivery.channel !== current.platform || job.creatorOpenId !== current.senderOpenId) {
      throw new Error("只能操作自己创建的定时任务");
    }
    return this.applyAction(action, job);
  }

  /** 后台管理员身份由 HTTP 层验证，管理任务不冒充原创建者。 */
  mutateAsAdmin(action: "pause" | "resume" | "run_now", job: ScheduledJob) {
    return this.applyAction(action, job);
  }

  private async applyAction(action: "pause" | "resume" | "delete" | "run_now", job: ScheduledJob) {
    if (action === "delete") {
      await this.store.deleteJob(job.id);
      return job;
    }
    const previous = { ...job };
    const now = new Date();
    if (action === "pause") job.enabled = false;
    if (action === "run_now") {
      job.enabled = true;
      job.nextRunAt = now.toISOString();
    }
    if (action === "resume") {
      job.enabled = true;
      job.nextRunAt = initialNextRun(job.schedule, now).toISOString();
    }
    job.updatedAt = now.toISOString();
    if (!(await this.updateSchedule(job, previous))) throw new ScheduledConflictError();
    return job;
  }

  /** 执行成功或已存在相同运行记录后推进下次时间，一次性任务自动停用。 */
  async advance(job: ScheduledJob, scheduledAt: string): Promise<boolean> {
    const previous = { ...job };
    const next = job.schedule.kind === "at" ? undefined : nextRun(job.schedule, new Date(scheduledAt));
    job.enabled = next !== undefined;
    if (next) job.nextRunAt = next.toISOString();
    job.updatedAt = new Date().toISOString();
    return this.updateSchedule(job, previous);
  }

  private async updateSchedule(job: ScheduledJob, previous: ScheduledJob): Promise<boolean> {
    if (this.store.updateJobSchedule) return this.store.updateJobSchedule(job, previous);
    await this.store.writeJob(job);
    return true;
  }
}
