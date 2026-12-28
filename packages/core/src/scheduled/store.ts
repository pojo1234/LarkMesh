/** 持久化任务定义、执行记录和分段消息回执，支持按消息反查执行结果。 */
import type { ChannelPlatform } from "../channels/channel.js";
import type { Queryable } from "../../../database/src/types.js";
import type {
  ScheduledDeliveryRecord,
  ScheduledJob,
  ScheduledRun,
} from "./types.js";

export interface ScheduledRepository {
  readJob(id: string): Promise<ScheduledJob | undefined>;
  listJobs(dueAt?: Date): Promise<ScheduledJob[]>;
  listJobsInScope(channel: ChannelPlatform, scope: string): Promise<ScheduledJob[]>;
  insertJob(job: ScheduledJob): Promise<void>;
  updateJobSchedule(job: ScheduledJob, previous: ScheduledJob): Promise<boolean>;
  deleteJob(id: string): Promise<void>;
  readRun(id: string): Promise<ScheduledRun | undefined>;
  updateRun(run: ScheduledRun): Promise<void>;
  claimRun(run: ScheduledRun, nextRunAt?: Date): Promise<boolean>;
  /** 按运行记录一次保存全部分段。 */
  writeDelivery(delivery: ScheduledDeliveryRecord): Promise<void>;
  /** 按渠道和消息反查，引用时还需匹配会话。 */
  readDeliveredRun(channel: ChannelPlatform, messageId: string, scope?: string): Promise<ScheduledRun | undefined>;
}

type JobRow = {
  id: string;
  name: string;
  trigger: ScheduledJob["schedule"];
  instruction: string;
  delivery: ScheduledJob["delivery"];
  owner: { creatorOpenId: string };
  enabled: boolean;
  next_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type RunDelivery = {
  messages?: Array<{ messageId: string; scope: string; deliveredAt: string }>;
};

type RunRow = {
  id: string;
  job_id: string;
  idempotency_key: string;
  scheduled_at: Date;
  execution_status: ScheduledRun["status"];
  started_at: Date;
  completed_at: Date | null;
  result_summary: string | null;
  result_data: { contextAttached?: boolean };
  delivery: RunDelivery;
  error_message: string | null;
};

/** 将数据库计划和投递字段还原成任务定义。 */
const jobFromRow = (row: JobRow): ScheduledJob => ({
  id: row.id,
  name: row.name,
  schedule: row.trigger,
  instruction: row.instruction,
  creatorOpenId: row.owner.creatorOpenId,
  delivery: { ...row.delivery, channel: row.delivery.channel ?? "feishu" },
  enabled: row.enabled,
  nextRunAt: row.next_run_at?.toISOString() ?? "",
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/** 从数据库执行记录还原结果和会话追加状态。 */
const runFromRow = (row: RunRow): ScheduledRun => ({
  id: row.id,
  jobId: row.job_id,
  scheduledAt: row.scheduled_at.toISOString(),
  idempotencyKey: row.idempotency_key,
  status: row.execution_status,
  startedAt: row.started_at.toISOString(),
  ...(row.completed_at ? { completedAt: row.completed_at.toISOString() } : {}),
  ...(row.result_summary ? { result: row.result_summary } : {}),
  ...(row.delivery.messages?.[0]?.messageId ? { deliveredMessageId: row.delivery.messages[0].messageId } : {}),
  contextAttached: row.result_data.contextAttached ?? false,
  ...(row.error_message ? { error: row.error_message } : {}),
});

const jobColumns = `id, name, trigger, instruction, delivery, owner, enabled,
  next_run_at, created_at, updated_at`;
const runColumns = `id, job_id, idempotency_key, scheduled_at, execution_status,
  started_at, completed_at, result_summary, result_data, delivery, error_message`;

/** PostgreSQL 定时任务仓库；任务、运行和渠道交付反查使用同一事务数据库。 */
export class PostgresScheduledStore implements ScheduledRepository {
  /** 复用连接池持久化计划、执行结果和分段回执。 */
  constructor(private readonly pool: Queryable) {}

  /** 按任务 ID 查询计划，缺失时返回空值。 */
  async readJob(id: string): Promise<ScheduledJob | undefined> {
    const result = await this.pool.query<JobRow>(
      `SELECT ${jobColumns} FROM larkmesh.automation_job WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return result.rows[0] ? jobFromRow(result.rows[0]) : undefined;
  }

  /** 传入截止时间时只查询已启用的到期任务，利用计划时间索引。 */
  async listJobs(dueAt?: Date): Promise<ScheduledJob[]> {
    const result = await this.pool.query<JobRow>(
      `SELECT ${jobColumns} FROM larkmesh.automation_job WHERE deleted_at IS NULL
       ${dueAt ? "AND enabled AND next_run_at <= $1 ORDER BY next_run_at, id" : ""}`,
      dueAt ? [dueAt] : [],
    );
    return result.rows.map(jobFromRow);
  }

  /** 只加载当前渠道和会话的计划，旧数据缺失渠道时沿用飞书。 */
  async listJobsInScope(channel: ChannelPlatform, scope: string): Promise<ScheduledJob[]> {
    const result = await this.pool.query<JobRow>(
      `SELECT ${jobColumns} FROM larkmesh.automation_job
       WHERE deleted_at IS NULL AND COALESCE(delivery ->> 'channel', 'feishu') = $1 AND delivery ->> 'scope' = $2
       ORDER BY next_run_at NULLS FIRST, id`,
      [channel, scope],
    );
    return result.rows.map(jobFromRow);
  }

  /** 新建任务时不允许覆盖已有计划，后续状态变更单独检查版本。 */
  async insertJob(job: ScheduledJob): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.automation_job
         (id, name, trigger, instruction, delivery, owner, enabled, next_run_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULLIF($8, '')::timestamptz, $9, $10)`,
      [
        job.id, job.name, job.schedule, job.instruction, job.delivery,
        { creatorOpenId: job.creatorOpenId }, job.enabled, job.nextRunAt, job.createdAt, job.updatedAt,
      ],
    );
  }

  /** 只改调度状态，避免后台提交覆盖并发推进或软删除。 */
  async updateJobSchedule(job: ScheduledJob, previous: ScheduledJob): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE larkmesh.automation_job SET enabled = $2, next_run_at = NULLIF($3, '')::timestamptz, updated_at = $4
       WHERE id = $1 AND deleted_at IS NULL AND enabled = $5
         AND next_run_at IS NOT DISTINCT FROM NULLIF($6, '')::timestamptz`,
      [job.id, job.enabled, job.nextRunAt, job.updatedAt, previous.enabled, previous.nextRunAt],
    );
    return result.rowCount === 1;
  }

  /** 从可调度任务集合移除指定计划。 */
  async deleteJob(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE larkmesh.automation_job SET enabled = FALSE, deleted_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id],
    );
  }

  /** 按运行 ID 获取当次结果和执行状态。 */
  async readRun(id: string): Promise<ScheduledRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `SELECT ${runColumns} FROM larkmesh.automation_run WHERE id = $1`,
      [id],
    );
    return result.rows[0] ? runFromRow(result.rows[0]) : undefined;
  }

  /** 仅更新已领取的运行记录，保留领取时的幂等键和投递回执。 */
  async updateRun(run: ScheduledRun): Promise<void> {
    const result = await this.pool.query(
      `UPDATE larkmesh.automation_run SET execution_status = $2, completed_at = $3,
         result_summary = $4, result_data = $5, error_message = $6 WHERE id = $1`,
      [run.id, run.status, run.completedAt ?? null, run.result ?? null, { contextAttached: run.contextAttached }, run.error ?? null],
    );
    if (result.rowCount !== 1) throw new Error("定时任务运行记录不存在");
  }

  /** 条件更新锁定到期计划，同一条 SQL 写入执行记录。任一步失败都会回滚。 */
  async claimRun(run: ScheduledRun, nextRunAt?: Date): Promise<boolean> {
    const result = await this.pool.query(
      `WITH advanced AS (
         UPDATE larkmesh.automation_job
         SET enabled = $5::timestamptz IS NOT NULL,
             next_run_at = COALESCE($5::timestamptz, next_run_at), updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND enabled AND deleted_at IS NULL AND next_run_at = $4
           AND NOT EXISTS (SELECT 1 FROM larkmesh.automation_run WHERE idempotency_key = $3)
         RETURNING id
       )
       INSERT INTO larkmesh.automation_run
         (id, job_id, idempotency_key, scheduled_at, execution_status, started_at)
       SELECT $1, id, $3, $4, 'running', $6 FROM advanced`,
      [run.id, run.jobId, run.idempotencyKey, run.scheduledAt, nextRunAt ?? null, run.startedAt],
    );
    return result.rowCount === 1;
  }

  /** 一次写入全部分段，保留历史回执及原有 JSON 结构。 */
  async writeDelivery({ runId, channel, scope, deliveredAt, messageIds }: ScheduledDeliveryRecord): Promise<void> {
    const messages = messageIds.map((messageId) => ({ channel, messageId, scope, deliveredAt }));
    await this.pool.query(
      `UPDATE larkmesh.automation_run SET delivery = jsonb_set(
         jsonb_set(delivery, '{status}', '"sent"'::jsonb, true),
         '{messages}', COALESCE(delivery -> 'messages', '[]'::jsonb) || $2::jsonb, true)
       WHERE id = $1`,
      [runId, JSON.stringify(messages)],
    );
  }

  /** 用消息索引直接读取运行结果。引用时限定原会话，旧回执默认属于飞书。 */
  async readDeliveredRun(channel: ChannelPlatform, messageId: string, scope?: string): Promise<ScheduledRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `SELECT ${runColumns} FROM larkmesh.automation_run
       WHERE delivery @> $3::jsonb AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(delivery -> 'messages') message
         WHERE message ->> 'messageId' = $1 AND COALESCE(message ->> 'channel', 'feishu') = $2
           AND ($4::text IS NULL OR message ->> 'scope' = $4)
       ) LIMIT 1`,
      [messageId, channel, { messages: [{ messageId }] }, scope ?? null],
    );
    return result.rows[0] ? runFromRow(result.rows[0]) : undefined;
  }
}
