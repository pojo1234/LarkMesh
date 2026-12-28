/** 扫描到期任务，协调执行权、模型调用、消息投递与结果回写。 */
import { randomUUID } from "node:crypto";
import { channelNames, scopeKind, type MessageSource, type OutboundMessage, type SentMessage } from "../channels/channel.js";
import { toolActivity, type Activity } from "../activity.js";
import { stableId } from "../storage.js";
import type { AgentRuntime } from "../agent/runtime.js";
import { nextRun } from "./schedule.js";
import type { ScheduledRepository } from "./store.js";
import type { ScheduledDeliveryTarget, ScheduledJob, ScheduledRun } from "./types.js";

/** 调度器只提供投递目标和内容，实际连接在发送时解析。 */
type Publish = (target: ScheduledDeliveryTarget, message: OutboundMessage) => Promise<SentMessage>;

/** 渠道关闭或用户权限被收回时，不再向原会话发送失败通知。 */
class DeliveryDenied extends Error {
  /** 标记权限已失效，阻止后续推送失败通知。 */
  constructor() { super("当前渠道或身份未获准执行此操作"); }
}

/** 执行到期任务；计划时间决定幂等键，聊天上下文与执行 Session 相互隔离。 */
export class ScheduledTaskRunner {
  /** 注入模型与投递方法，避免执行器持有具体渠道连接。 */
  constructor(
    private readonly store: ScheduledRepository,
    private readonly agent: AgentRuntime,
    private readonly publish: Publish,
    private readonly access?: (source: MessageSource) => boolean,
    private readonly record?: (event: Activity) => void,
  ) {}

  /** 记录所有分段回执。消息已送达时，即使后续入库失败也不能再发送一条失败通知。 */
  private async saveDelivery(job: ScheduledJob, run: ScheduledRun, sent: SentMessage) {
    run.deliveredMessageId = sent.messageId;
    run.completedAt ??= new Date().toISOString();
    await this.store.writeDelivery({
      channel: job.delivery.channel, scope: job.delivery.scope, runId: run.id,
      messageIds: sent.messageIds?.length ? sent.messageIds : [sent.messageId], deliveredAt: run.completedAt,
    });
  }

  /** 定时回合使用独立会话，模型只需生成推送正文。 */
  private generate(job: ScheduledJob, run: ScheduledRun, source: MessageSource) {
    return this.agent.run({
      onToolFinished: toolActivity(this.record, source, run.id),
      scopeId: stableId(source.messageId),
      prompt: [
        `<scheduled_task job_id="${job.id}" run_id="${run.id}" scheduled_at="${run.scheduledAt}">`,
        job.instruction,
        "</scheduled_task>",
        `这是一次已确认的定时执行。系统会自动发送你的回答，无需调用发送工具。仅输出任务要求的正文，不附执行说明。直接给出供${channelNames[job.delivery.channel]}推送的最终结果，不要创建、修改或删除其他定时任务。`,
      ].join("\n"),
      source,
      scheduled: true,
      isCurrent: () => this.access?.(source) ?? true,
    });
  }

  /** 投递完成后尝试同步聊天历史，追加失败不改变投递状态。 */
  private async appendContext(job: ScheduledJob, run: ScheduledRun, messageId: string) {
    if (!this.agent.appendExternalContext) return;
    try {
      await this.agent.appendExternalContext({
        scope: job.delivery.scope,
        customType: "scheduled_result",
        content: [
          `<scheduled_result job_id="${job.id}" run_id="${run.id}" message_id="${messageId}" executed_at="${run.completedAt}">`,
          run.result,
          "</scheduled_result>",
        ].join("\n"),
        details: { jobId: job.id, runId: run.id, channel: job.delivery.channel, messageId },
      });
      run.contextAttached = true;
    } catch (error) {
      console.error("failed to append scheduled result to conversation", { jobId: job.id, runId: run.id, error });
    }
  }

  /** 先记录失败，再向仍有权限的会话发送一次通知。 */
  private async fail(job: ScheduledJob, run: ScheduledRun, source: MessageSource, error: unknown) {
    run.status = "failed";
    run.completedAt = new Date().toISOString();
    run.error = error instanceof Error ? error.message : "定时任务执行失败";
    await this.store.updateRun(run);
    if (error instanceof DeliveryDenied || this.access?.(source) === false) return;
    try {
      const sent = await this.publish(job.delivery, {
        kind: "error",
        title: job.name,
        text: `定时任务“${job.name}”执行失败，请稍后重试或联系维护人员。\n运行 ID：${run.id}`,
      });
      // 失败状态已在发送前保存，此处只需追加回执。
      await this.saveDelivery(job, run, sent);
    } catch (deliveryError) {
      console.error("failed to deliver scheduled task error", { jobId: job.id, runId: run.id, deliveryError });
    }
    throw error;
  }

  /** 调用模型和实际投递前分别检查权限，已送达的结果不再补发失败通知。 */
  async execute(job: ScheduledJob, run: ScheduledRun): Promise<void> {
    const started = Date.now();
    const source: MessageSource = {
      platform: job.delivery.channel,
      messageId: `scheduled:${run.id}`,
      chatId: job.delivery.chatId,
      chatType: scopeKind(job.delivery.scope) === "dm" ? "p2p" : "group",
      scope: job.delivery.scope,
      senderOpenId: job.creatorOpenId,
      rootId: job.delivery.rootMessageId,
      threadId: job.delivery.threadId,
      occurredAt: run.scheduledAt,
    };
    try {
      if (this.access?.(source) === false) throw new DeliveryDenied();
      const turn = await this.generate(job, run, source);
      run.result = turn.text;
      await this.store.updateRun(run);

      if (this.access?.(source) === false) throw new DeliveryDenied();
      const sent = await this.publish(job.delivery, {
        kind: "answer",
        title: job.name,
        text: turn.text,
      });
      run.status = "completed";
      await this.saveDelivery(job, run, sent);

      await this.appendContext(job, run, sent.messageId);
      await this.store.updateRun(run);
    } catch (error) {
      if (run.deliveredMessageId) {
        console.error("scheduled_delivery_persistence_failed", { jobId: job.id, runId: run.id, error });
        await this.store.updateRun(run);
        throw error;
      }
      await this.fail(job, run, source, error);
    } finally {
      this.record?.({
        channel: job.delivery.channel, scope: job.delivery.scope, reference: run.id,
        kind: "scheduled", operation: "scheduled_run", status: run.status === "completed" ? "completed" : "failed",
        durationMs: Date.now() - started,
      });
    }
  }
}

/** 调度循环；持久任务由计划时间和数据库唯一幂等键防止重复执行。 */
export class ScheduledTaskScheduler {
  private timer?: NodeJS.Timeout;
  private readonly polls = new Set<Promise<void>>();

  /** 按配置间隔扫描到期计划，并在领取前过滤不可用渠道。 */
  constructor(
    private readonly store: ScheduledRepository,
    private readonly runner: ScheduledTaskRunner,
    private readonly intervalMs = 1_000,
    private readonly canDeliver?: (target: ScheduledDeliveryTarget) => boolean,
  ) {}

  /** 后台与就绪接口直接报告实际轮询状态。 */
  get isRunning() { return this.timer !== undefined; }

  /** 先原子领取，再走正常权限检查和投递。后台调用仅等待领取，停机仍需等待执行完毕。 */
  retry(job: ScheduledJob, failedId: string): Promise<boolean> {
    if (!this.isRunning || !this.store.claimRetry || this.canDeliver?.(job.delivery) === false) {
      return Promise.resolve(false);
    }
    const now = new Date().toISOString();
    const run: ScheduledRun = {
      id: randomUUID(), jobId: job.id, idempotencyKey: "retry:" + failedId, status: "running",
      startedAt: now, scheduledAt: now, contextAttached: false,
    };
    const claim = this.store.claimRetry(run, failedId, job.updatedAt);
    const work = claim.then(async claimed => {
      if (claimed) await this.runner.execute(job, run);
    }).catch(() => console.error("scheduled retry failed", { jobId: job.id, runId: run.id }));
    this.polls.add(work);
    void work.finally(() => this.polls.delete(work));
    return claim;
  }

  /** 首次启动先扫描一次，再按固定周期轮询。 */
  start(): void {
    if (this.timer) return;
    /** 单次扫描失败不阻止后续轮询。 */
    const poll = () => this.tick().catch((error) => console.error("scheduled task tick failed", error));
    void poll();
    this.timer = setInterval(poll, this.intervalMs);
    this.timer.unref();
  }

  /** 立即停止轮询，等待已开始的查询、投递与回写全部结束。 */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled(this.polls);
  }

  /** 从查询开始跟踪整轮扫描，领取之前先核对投递渠道和机器人。 */
  async tick(now = new Date()): Promise<void> {
    const poll = this.store.listJobs(now).then(async (jobs) => {
      const due = jobs.filter((job) => this.canDeliver?.(job.delivery) ?? true);
      await Promise.all(due.map((job) => this.startJob(job)));
    });
    this.polls.add(poll);
    try { await poll; }
    finally { this.polls.delete(poll); }
  }

  /** 按计划时刻领取任务并推进计划，只有领取成功的实例才能执行。 */
  private async startJob(job: ScheduledJob): Promise<void> {
    const scheduledAt = job.nextRunAt;
    const run: ScheduledRun = {
      id: randomUUID(),
      jobId: job.id,
      scheduledAt,
      idempotencyKey: `${job.id}:${scheduledAt}`,
      status: "running",
      startedAt: new Date().toISOString(),
      contextAttached: false,
    };
    try {
      // 提前手动执行一次性任务也会消耗本次计划，不能在原时间再次发送。
      const next = job.schedule.kind === "at" ? undefined : nextRun(job.schedule, new Date(scheduledAt));
      if (await this.store.claimRun(run, next, job.updatedAt)) await this.runner.execute(job, run);
    } catch (error) {
      console.error("scheduled task failed", { jobId: job.id, runId: run.id, error });
    }
  }
}
