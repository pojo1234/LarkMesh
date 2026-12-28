/** 处理定时任务的创建、查询与人工变更，自动推进由调度器领取任务时完成。 */
import { randomUUID } from "node:crypto";
import { scopeKind, type MessageSource } from "../channels/channel.js";
import { initialNextRun } from "./schedule.js";
import type { ScheduledRepository } from "./store.js";
import type { ScheduleDefinition, ScheduledJob } from "./types.js";

type CreateScheduleDefinition = ScheduleDefinition | { kind: "after"; delaySeconds: number };

/** 提示调用方当前计划已被另一操作更新。 */
export class ScheduledConflictError extends Error {
  /** 提示操作者刷新已被并发修改的任务。 */
  constructor() { super("任务状态已经改变，请刷新后重试。"); }
}

/** 管理定时任务定义；信息不完整时由模型先追问，参数明确后直接创建。 */
export class ScheduledJobService {
  /** 让工具和后台通过同一仓库修改计划。 */
  constructor(private readonly store: ScheduledRepository) {}

  /** 验证当前操作者是否可读取运行结果，避免工具与存储访问规则耦合。 */
  async result(params: { runId?: string; messageId?: string }, current: MessageSource) {
    if (!params.runId && !params.messageId) throw new Error("runId 和 messageId 至少提供一个");
    const run = params.runId
      ? await this.store.readRun(params.runId)
      : await this.store.readDeliveredRun(current.platform, params.messageId!);
    if (!run) throw new Error("没有找到定时任务运行记录");
    const job = await this.store.readJob(run.jobId);
    if (!job || job.delivery.channel !== current.platform ||
      (job.delivery.scope !== current.scope && (current.platform === "web" || job.creatorOpenId !== current.senderOpenId))) {
      throw new Error("无权读取该定时任务结果");
    }
    return run;
  }

  /** 基于执行时刻计算相对延迟，并绑定创建者和当前会话作为默认投递目标。 */
  async create(
    params: { name: string; instruction: string; schedule: CreateScheduleDefinition },
    current: MessageSource,
  ) {
    if (!current.senderOpenId) throw new Error("当前消息缺少创建者身份");
    const now = new Date();
    // 相对时间由 Runtime 基于工具执行时刻计算，避免模型猜测当前时间和时区。
    const schedule: ScheduleDefinition = params.schedule.kind === "after"
      ? { kind: "at", at: new Date(now.getTime() + params.schedule.delaySeconds * 1_000).toISOString() }
      : params.schedule;
    const job: ScheduledJob = {
      id: randomUUID(),
      name: params.name.trim(),
      instruction: params.instruction.trim(),
      schedule,
      creatorOpenId: current.senderOpenId,
      delivery: {
        channel: current.platform,
        chatId: current.chatId,
        scope: current.scope,
        threadId: current.threadId,
        rootMessageId: scopeKind(current.scope) === "topic"
          ? current.rootId ?? current.messageId
          : undefined,
      },
      enabled: true,
      nextRunAt: initialNextRun(schedule, now).toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    await this.store.insertJob(job);
    return job;
  }

  /** 只列出当前会话中的任务，按下次执行时间排序。 */
  async list(current: MessageSource) {
    return this.store.listJobsInScope(current.platform, current.scope);
  }

  /** 任务变更统一检查创建者身份，避免 Tool 与其他入口各自维护权限规则。 */
  async mutate(
    action: "pause" | "resume" | "delete" | "run_now",
    jobId: string,
    current: MessageSource,
  ) {
    const job = await this.store.readJob(jobId);
    if (!job) throw new Error("定时任务不存在");
    // 各 Web 会话共用 local 身份，工具还需核对会话，防止重新启用已删除会话的任务。
    if (job.delivery.channel !== current.platform || job.creatorOpenId !== current.senderOpenId ||
      (current.platform === "web" && job.delivery.scope !== current.scope)) {
      throw new Error("只能操作自己创建的定时任务");
    }
    return this.applyAction(action, job);
  }

  /** 后台管理员身份由 HTTP 层验证，管理任务不冒充原创建者。 */
  mutateAsAdmin(action: "pause" | "resume" | "run_now", job: ScheduledJob) {
    return this.applyAction(action, job);
  }

  /** 统一处理后台与工具的任务变更，使用修改前的版本防止覆盖。 */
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
    job.updatedAt = new Date(Math.max(+now, Date.parse(previous.updatedAt) + 1)).toISOString();
    if (!(await this.store.updateJobSchedule(job, previous))) throw new ScheduledConflictError();
    return job;
  }
}
