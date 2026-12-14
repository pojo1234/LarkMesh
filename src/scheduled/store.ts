import type { ChannelPlatform } from "../conversation/channel.js";
import { randomUUID } from "node:crypto";
import { open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { atomicWrite, readJson, stableId, type DataPaths } from "../storage.js";
import type {
  ScheduledDeliveryRecord,
  ScheduledJob,
  ScheduledRun,
} from "./types.js";

const listJson = async <T>(directory: string): Promise<T[]> => {
  const names = await readdir(directory);
  const items = await Promise.all(names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<T>(join(directory, name))));
  const result: T[] = [];
  for (const item of items) {
    if (item !== undefined) result.push(item);
  }
  return result;
};

export interface ScheduledRepository {
  readJob(id: string): Promise<ScheduledJob | undefined>;
  listJobs(): Promise<ScheduledJob[]>;
  writeJob(job: ScheduledJob): Promise<void>;
  updateJobSchedule?(job: ScheduledJob, previous: ScheduledJob): Promise<boolean>;
  deleteJob(id: string): Promise<void>;
  readRun(id: string): Promise<ScheduledRun | undefined>;
  listRuns(): Promise<ScheduledRun[]>;
  writeRun(run: ScheduledRun): Promise<void>;
  claimRun(run: ScheduledRun): Promise<boolean>;
  writeDelivery(delivery: ScheduledDeliveryRecord): Promise<void>;
  readDelivery(messageId: string): Promise<ScheduledDeliveryRecord | undefined>;
  newId(): string;
}

/** 旧 JSON 实现仅保留给迁移兼容和单元测试。 */
export class ScheduledStore implements ScheduledRepository {
  constructor(private readonly paths: DataPaths) {}

  readJob(id: string): Promise<ScheduledJob | undefined> {
    return readJson<ScheduledJob>(this.jobPath(id));
  }

  listJobs(): Promise<ScheduledJob[]> {
    return listJson<ScheduledJob>(this.paths.scheduledJobs);
  }

  writeJob(job: ScheduledJob): Promise<void> {
    return atomicWrite(this.jobPath(job.id), JSON.stringify(job, null, 2));
  }

  deleteJob(id: string): Promise<void> {
    return rm(this.jobPath(id), { force: true });
  }

  readRun(id: string): Promise<ScheduledRun | undefined> {
    return readJson<ScheduledRun>(this.runPath(id));
  }

  listRuns(): Promise<ScheduledRun[]> {
    return listJson<ScheduledRun>(this.paths.scheduledRuns);
  }

  writeRun(run: ScheduledRun): Promise<void> {
    return atomicWrite(this.runPath(run.id), JSON.stringify(run, null, 2));
  }

  /** 独占创建幂等占位；相同任务和计划时间只能进入一次执行链路。 */
  async claimRun(run: ScheduledRun): Promise<boolean> {
    const path = this.runPath(run.id);
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify(run, null, 2));
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  writeDelivery(delivery: ScheduledDeliveryRecord): Promise<void> {
    return atomicWrite(this.deliveryPath(delivery.messageId), JSON.stringify(delivery, null, 2));
  }

  readDelivery(messageId: string): Promise<ScheduledDeliveryRecord | undefined> {
    return readJson<ScheduledDeliveryRecord>(this.deliveryPath(messageId));
  }

  newId(): string {
    return randomUUID();
  }

  private jobPath(id: string): string {
    return join(this.paths.scheduledJobs, `${stableId(id)}.json`);
  }

  private runPath(id: string): string {
    return join(this.paths.scheduledRuns, `${stableId(id)}.json`);
  }

  private deliveryPath(messageId: string): string {
    return join(this.paths.scheduledDeliveries, `${stableId(messageId)}.json`);
  }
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
  status?: string;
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

/** PostgreSQL 定时任务仓库；任务、运行和飞书交付反查使用同一事务数据库。 */
export class PostgresScheduledStore implements ScheduledRepository {
  constructor(private readonly pool: Pool) {}

  async readJob(id: string): Promise<ScheduledJob | undefined> {
    const result = await this.pool.query<JobRow>(
      `SELECT ${jobColumns} FROM larkmesh.automation_job WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return result.rows[0] ? jobFromRow(result.rows[0]) : undefined;
  }

  async listJobs(): Promise<ScheduledJob[]> {
    const result = await this.pool.query<JobRow>(
      `SELECT ${jobColumns} FROM larkmesh.automation_job WHERE deleted_at IS NULL`,
    );
    return result.rows.map(jobFromRow);
  }

  async writeJob(job: ScheduledJob): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.automation_job
         (id, name, trigger, instruction, delivery, owner, enabled, next_run_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULLIF($8, '')::timestamptz, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, trigger = EXCLUDED.trigger, instruction = EXCLUDED.instruction,
         delivery = EXCLUDED.delivery, owner = EXCLUDED.owner, enabled = EXCLUDED.enabled,
         next_run_at = EXCLUDED.next_run_at, updated_at = EXCLUDED.updated_at`,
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

  async deleteJob(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE larkmesh.automation_job SET enabled = FALSE, deleted_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id],
    );
  }

  async readRun(id: string): Promise<ScheduledRun | undefined> {
    const result = await this.pool.query<RunRow>(
      `SELECT ${runColumns} FROM larkmesh.automation_run WHERE id = $1`,
      [id],
    );
    return result.rows[0] ? runFromRow(result.rows[0]) : undefined;
  }

  async listRuns(): Promise<ScheduledRun[]> {
    const result = await this.pool.query<RunRow>(`SELECT ${runColumns} FROM larkmesh.automation_run`);
    return result.rows.map(runFromRow);
  }

  async writeRun(run: ScheduledRun): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.automation_run
         (id, job_id, idempotency_key, scheduled_at, execution_status, started_at,
          completed_at, result_summary, result_data, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         execution_status = EXCLUDED.execution_status, completed_at = EXCLUDED.completed_at,
         result_summary = EXCLUDED.result_summary, result_data = EXCLUDED.result_data,
         error_message = EXCLUDED.error_message`,
      [
        run.id, run.jobId, run.idempotencyKey, run.scheduledAt, run.status, run.startedAt,
        run.completedAt ?? null, run.result ?? null, { contextAttached: run.contextAttached }, run.error ?? null,
      ],
    );
  }

  async claimRun(run: ScheduledRun): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO larkmesh.automation_run
         (id, job_id, idempotency_key, scheduled_at, execution_status, started_at, result_data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [run.id, run.jobId, run.idempotencyKey, run.scheduledAt, run.status, run.startedAt, { contextAttached: false }],
    );
    return result.rowCount === 1;
  }

  async writeDelivery(item: ScheduledDeliveryRecord): Promise<void> {
    await this.pool.query(
      `UPDATE larkmesh.automation_run SET delivery = jsonb_set(
         jsonb_set(delivery, '{status}', '"sent"'::jsonb, true),
         '{messages}', COALESCE(delivery -> 'messages', '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object('channel', $2::text, 'messageId', $3::text, 'scope', $4::text, 'deliveredAt', $5::text)
         ), true)
       WHERE id = $1`,
      [item.runId, item.channel, item.messageId, item.scope, item.deliveredAt],
    );
  }

  async readDelivery(messageId: string): Promise<ScheduledDeliveryRecord | undefined> {
    const result = await this.pool.query<{
      id: string;
      job_id: string;
      message: { channel: ChannelPlatform; messageId: string; scope: string; deliveredAt: string };
    }>(
      `SELECT run.id, run.job_id, message
       FROM larkmesh.automation_run run
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(run.delivery -> 'messages', '[]'::jsonb)) message
       WHERE message ->> 'messageId' = $1 LIMIT 1`,
      [messageId],
    );
    const row = result.rows[0];
    return row ? {
      channel: row.message.channel,
      messageId: row.message.messageId,
      jobId: row.job_id,
      runId: row.id,
      scope: row.message.scope,
      deliveredAt: row.message.deliveredAt,
    } : undefined;
  }

  newId(): string {
    return randomUUID();
  }
}
