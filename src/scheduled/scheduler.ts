import type { ChannelPlatform } from "../conversation/channel.js";
import { stableId } from "../storage.js";
import type { AgentRuntime } from "../agent/runtime.js";
import type { MemorySource } from "../memory/store.js";
import type { OutboundMessage } from "../feishu/cards.js";
import type { SentMessage } from "../feishu/types.js";
import { ScheduledJobService } from "./service.js";
import type { ScheduledRepository } from "./store.js";
import type { ScheduledDeliveryTarget, ScheduledJob, ScheduledRun } from "./types.js";

export interface ScheduledPublisher {
  sendScheduled(
    target: ScheduledDeliveryTarget,
    message: OutboundMessage,
  ): Promise<SentMessage & { messageIds?: string[] }>;
}

/** 执行到期任务；计划时间决定幂等键，聊天上下文与执行 Session 相互隔离。 */
export class ScheduledTaskRunner {
  constructor(
    private readonly store: ScheduledRepository,
    private readonly agent: AgentRuntime,
    private readonly publishers: ReadonlyMap<ChannelPlatform, ScheduledPublisher>,
  ) {}

  /** 调度规则共用；执行交付时按任务渠道选择飞书或企微 Publisher。 */
  async execute(job: ScheduledJob, run: ScheduledRun): Promise<void> {
    const publisher = this.publishers.get(job.delivery.channel);
    if (!publisher) throw new Error(`定时任务渠道未配置: ${job.delivery.channel}`);
    try {
      const source: MemorySource = {
        platform: job.delivery.channel,
        messageId: `scheduled:${run.id}`,
        chatId: job.delivery.chatId,
        chatType: job.delivery.scope.startsWith("dm:") || (job.delivery.channel === "dingtalk" && job.delivery.scope.split(":")[2] === "dm") ? "p2p" : "group",
        scope: job.delivery.scope,
        senderOpenId: job.creatorOpenId,
        rootId: job.delivery.rootMessageId,
        threadId: job.delivery.threadId,
        occurredAt: run.scheduledAt,
      };
      const turn = await this.agent.run({
        scopeId: stableId(`scheduled:${run.id}`),
        channelPlatform: job.delivery.channel,
        prompt: [
          `<scheduled_task job_id="${job.id}" run_id="${run.id}" scheduled_at="${run.scheduledAt}">`,
          job.instruction,
          "</scheduled_task>",
          `这是一次已确认的定时执行。完成任务并直接给出供${{ feishu: "飞书", wecom: "企业微信", dingtalk: "钉钉" }[job.delivery.channel]}推送的最终结果，不要创建、修改或删除其他定时任务。`,
        ].join("\n"),
        source,
        allowScheduling: false,
      });
      run.result = turn.text;
      await this.store.writeRun(run);

      const sent = await publisher.sendScheduled(job.delivery, {
        kind: "answer",
        title: job.name,
        text: turn.text,
      });
      run.deliveredMessageId = sent.messageId;
      run.status = "completed";
      run.completedAt = new Date().toISOString();
      await Promise.all((sent.messageIds ?? [sent.messageId]).map((messageId) => this.store.writeDelivery({
        channel: job.delivery.channel,
        messageId,
        jobId: job.id,
        runId: run.id,
        scope: job.delivery.scope,
        deliveredAt: run.completedAt!,
      })));

      if (this.agent.appendExternalContext) {
        try {
          await this.agent.appendExternalContext({
            scope: job.delivery.scope,
            customType: "scheduled_result",
            content: [
              `<scheduled_result job_id="${job.id}" run_id="${run.id}" message_id="${sent.messageId}" executed_at="${run.completedAt}">`,
              turn.text,
              "</scheduled_result>",
            ].join("\n"),
            details: { jobId: job.id, runId: run.id, channel: job.delivery.channel, messageId: sent.messageId },
          });
          run.contextAttached = true;
        } catch (error) {
          console.error("failed to append scheduled result to conversation", { jobId: job.id, runId: run.id, error });
        }
      }
      await this.store.writeRun(run);
    } catch (error) {
      run.status = "failed";
      run.completedAt = new Date().toISOString();
      run.error = error instanceof Error ? error.message : "定时任务执行失败";
      await this.store.writeRun(run);
      try {
        const sent = await publisher.sendScheduled(job.delivery, {
          kind: "error",
          title: job.name,
          text: `定时任务“${job.name}”执行失败，请稍后重试或联系维护人员。\n运行 ID：${run.id}`,
        });
        run.deliveredMessageId = sent.messageId;
        await Promise.all((sent.messageIds ?? [sent.messageId]).map((messageId) => this.store.writeDelivery({
          channel: job.delivery.channel,
          messageId,
          jobId: job.id,
          runId: run.id,
          scope: job.delivery.scope,
          deliveredAt: run.completedAt!,
        })));
        await this.store.writeRun(run);
      } catch (deliveryError) {
        console.error("failed to deliver scheduled task error", { jobId: job.id, runId: run.id, deliveryError });
      }
      throw error;
    }
  }
}

/** 调度循环；持久任务由计划时间和数据库唯一幂等键防止重复执行。 */
export class ScheduledTaskScheduler {
  private timer?: NodeJS.Timeout;
  private readonly running = new Set<string>();

  constructor(
    private readonly store: ScheduledRepository,
    private readonly jobs: ScheduledJobService,
    private readonly runner: ScheduledTaskRunner,
    private readonly intervalMs = 1_000,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick().catch((error) => console.error("scheduled task tick failed", error));
    this.timer = setInterval(() => {
      void this.tick().catch((error) => console.error("scheduled task tick failed", error));
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(now = new Date()): Promise<void> {
    const due = (await this.store.listJobs())
      .filter((job) => job.enabled && new Date(job.nextRunAt) <= now)
      .sort((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));
    await Promise.all(due.map((job) => this.startJob(job)));
  }

  private async startJob(job: ScheduledJob): Promise<void> {
    const scheduledAt = job.nextRunAt;
    const idempotencyKey = `${job.id}:${scheduledAt}`;
    const runId = this.store.newId();
    if (this.running.has(runId)) return;
    const run: ScheduledRun = {
      id: runId,
      jobId: job.id,
      scheduledAt,
      idempotencyKey,
      status: "running",
      startedAt: new Date().toISOString(),
      contextAttached: false,
    };
    const claimed = await this.store.claimRun(run);
    if (!claimed) {
      await this.jobs.advance(job, scheduledAt);
      return;
    }
    this.running.add(runId);
    try {
      // 先推进下次执行时间，避免长任务被后续 tick 再次领取。
      await this.jobs.advance(job, scheduledAt);
      await this.runner.execute(job, run);
    } catch (error) {
      console.error("scheduled task failed", { jobId: job.id, runId, error });
    } finally {
      this.running.delete(runId);
    }
  }
}
