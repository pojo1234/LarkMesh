/** 单元测试使用独立内存状态。数据库约束和 SQL 由 database.test.ts 在专用库验证。 */
import type { ChatMode } from "../../packages/core/src/channels/channel.js";
import type { EventClaimRepository } from "../../packages/core/src/conversation/claims.js";
import type { ConversationRepository, SessionBinding } from "../../packages/core/src/conversation/repository.js";
import type { ScheduledRepository } from "../../packages/core/src/scheduled/store.js";
import type { ScheduledDeliveryRecord, ScheduledJob, ScheduledRun } from "../../packages/core/src/scheduled/types.js";
import { WriteQueue } from "../../packages/core/src/storage.js";

/** 已完成的事件保留占位，失败的事件允许重试。 */
export function eventStore(): EventClaimRepository & { claimed: Set<string> } {
  const claimed = new Set<string>();
  return {
    claimed,
    /** 领取未处理事件。 */
    async claim(key) {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    /** 完成后保留去重键。 */
    async complete() {},
    /** 失败时允许重新领取。 */
    async release(key) { claimed.delete(key); },
  };
}

/** 同一测试中的服务和 Pi 共用绑定，跨测试无残留。 */
export function conversationStore() {
  const bindings = new Map<string, SessionBinding>();
  const modes = new Map<string, ChatMode>();
  /** 初次创建和重置时都等待模型生成实际会话文件。 */
  const pending = (scope: string, generation: number) => {
    const binding = { scope, sessionId: "pending", generation, updatedAt: new Date().toISOString() };
    bindings.set(scope, binding);
    return binding;
  };
  return {
    sessions: new WriteQueue(),
    /** 复用绑定或创建初始代次。 */
    async ensureBinding(scope) { return bindings.get(scope) ?? pending(scope, 0); },
    /** 重置时递增代次。 */
    async resetBinding(scope) { return pending(scope, (bindings.get(scope)?.generation ?? 0) + 1); },
    /** 忽略落后的绑定写入。 */
    async writeBinding(binding) {
      if ((bindings.get(binding.scope)?.generation ?? 0) <= binding.generation) bindings.set(binding.scope, binding);
    },
    /** 读取群模式。 */
    async readChatMode(chatId) { return modes.get(chatId); },
    /** 缓存群模式。 */
    async writeChatMode(chatId, mode) { modes.set(chatId, mode); },
    bindings,
  } satisfies ConversationRepository & { bindings: typeof bindings };
}

/** 读写时复制快照，避免修改返回值绕过计划的条件更新。 */
export function scheduledStore() {
  const jobs = new Map<string, ScheduledJob>();
  const runs = new Map<string, ScheduledRun>();
  const deliveries = new Map<string, ScheduledDeliveryRecord>();
  return {
    runs,
    /** 读取任务快照。 */
    async readJob(id) { return structuredClone(jobs.get(id)); },
    /** 模拟数据库的到期筛选和排序。 */
    async listJobs(dueAt) {
      const all = [...jobs.values()];
      return structuredClone(dueAt ? all.filter((job) => job.enabled && new Date(job.nextRunAt) <= dueAt)
        .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt) || a.id.localeCompare(b.id)) : all);
    },
    /** 只返回当前渠道和会话的任务。 */
    async listJobsInScope(channel, scope) {
      return (await this.listJobs()).filter((job) => job.delivery.channel === channel && job.delivery.scope === scope)
        .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt) || a.id.localeCompare(b.id));
    },
    /** 新建计划不能覆盖同名主键。 */
    async insertJob(job) {
      if (jobs.has(job.id)) throw new Error("定时任务已存在");
      jobs.set(job.id, structuredClone(job));
    },
    /** 仅在计划未被并发修改时推进。 */
    async updateJobSchedule(job, previous) {
      const saved = jobs.get(job.id);
      if (!saved || saved.enabled !== previous.enabled || saved.nextRunAt !== previous.nextRunAt) return false;
      jobs.set(job.id, structuredClone(job));
      return true;
    },
    /** 移除计划。 */
    async deleteJob(id) { jobs.delete(id); },
    /** 读取执行快照。 */
    async readRun(id) { return structuredClone(runs.get(id)); },
    /** 保存执行快照。 */
    async updateRun(run) {
      if (!runs.has(run.id)) throw new Error("定时任务运行记录不存在");
      runs.set(run.id, structuredClone(run));
    },
    /** 模拟按计划时刻领取和推进，暂停、删除或重复领取不修改计划。 */
    async claimRun(run, next?: Date) {
      const job = jobs.get(run.jobId);
      if (!job?.enabled || job.nextRunAt !== run.scheduledAt) return false;
      if ([...runs.values()].some((item) => item.idempotencyKey === run.idempotencyKey)) return false;
      runs.set(run.id, structuredClone(run));
      job.enabled = !!next;
      if (next) job.nextRunAt = next.toISOString();
      return true;
    },
    /** 同一投递的各分段都能反查到同一运行记录。 */
    async writeDelivery(item) {
      for (const id of item.messageIds) deliveries.set(`${item.channel}:${id}`, item);
    },
    /** 引用消息额外限定会话范围。 */
    async readDeliveredRun(channel, id, scope?: string) {
      const item = deliveries.get(`${channel}:${id}`);
      if (item && (scope === undefined || item.scope === scope)) return this.readRun(item.runId);
    },
  } satisfies ScheduledRepository & { runs: typeof runs };
}
