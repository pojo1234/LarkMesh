/** 读写后台活动和运行记录，供管理界面查询。 */
import type { Queryable } from "../../../database/src/types.js";
import type { Activity } from "../activity.js";
import type { Policy } from "./policy.js";

export interface PolicySnapshot {
  revision: number;
  settings: Policy;
}

/** 使用 PostgreSQL 保存活动摘要并查询任务历史。 */
export class AdminStore {
  /** 复用应用连接池，策略和活动记录使用同一数据库。 */
  constructor(private readonly database: Queryable) {}

  /** 异步写入活动记录，日志失败不阻塞业务请求。 */
  record(event: Activity): void {
    void this.database.query(
      `INSERT INTO larkmesh.admin_activity (channel, scope, reference, kind, operation, status, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [event.channel, event.scope?.slice(0, 512), event.reference?.slice(0, 512),
        event.kind, event.operation.slice(0, 100), event.status, event.durationMs],
    ).catch(() => console.warn("管理后台运行记录写入失败"));
  }

  /** 按渠道、操作和状态筛选最近的活动记录。 */
  async activity(channel: string | null, kind: string | null, status: string | null, search: string | null) {
    const { rows } = await this.database.query(
      `SELECT id, occurred_at AS "occurredAt", channel, scope, reference, kind, operation, status, duration_ms AS "durationMs"
       FROM larkmesh.admin_activity
       WHERE ($1::text IS NULL OR channel = $1) AND ($2::text IS NULL OR kind = $2)
         AND ($3::text IS NULL OR status = $3)
         AND ($4::text IS NULL OR strpos(coalesce(scope, ''), $4) > 0 OR strpos(coalesce(reference, ''), $4) > 0)
       ORDER BY occurred_at DESC, id DESC LIMIT 100`,
      [channel, kind, status, search],
    );
    return rows;
  }

  /** 列出指定定时任务的执行历史。 */
  async jobRuns(jobId: string) {
    const { rows } = await this.database.query(
      `SELECT id, execution_status AS status, scheduled_at AS "scheduledAt",
        COALESCE(jsonb_array_length(delivery -> 'messages'), 0) AS deliveries,
        CASE WHEN execution_status = 'failed' THEN left(error_message, 500) END AS error
       FROM larkmesh.automation_run WHERE job_id = $1 ORDER BY started_at DESC LIMIT 20`, [jobId],
    );
    return rows.map((row) => ({
      ...row,
      error: typeof row.error === "string" ? row.error.replace(/https?:\/\/\S+|(?:bearer|token|secret|api[_-]?key)[=: ]+\S+/gi, "[已隐藏]") : null,
    }));
  }
}
