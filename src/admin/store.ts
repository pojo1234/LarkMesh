/** 读写后台策略和运行记录，供管理界面查询。 */
import type { Pool } from "pg";
import type { Activity } from "../activity.js";
import { defaultPolicy, validatePolicy, type Policy } from "./policy.js";

export interface PolicySnapshot {
  revision: number;
  settings: Policy;
}

/** 使用 PostgreSQL 保存带版本的访问策略及活动摘要。 */
export class AdminStore {
  /** 复用应用连接池，策略和活动记录使用同一数据库。 */
  constructor(private readonly database: Pool) {}

  /** 读取当前版本，首次配置时使用默认策略。 */
  async loadPolicy(): Promise<PolicySnapshot> {
    const { rows } = await this.database.query<{ revision: number; settings: unknown }>(
      "SELECT revision, settings FROM larkmesh.admin_policy WHERE id = 1",
    );
    const current = rows[0];
    return current ? { revision: current.revision, settings: validatePolicy(current.settings) }
      : { revision: 0, settings: defaultPolicy() };
  }

  /** 仅更新预期版本，防止多个后台页面互相覆盖。 */
  async savePolicy(settings: Policy, revision: number): Promise<PolicySnapshot | undefined> {
    const result = revision === 0
      ? await this.database.query<{ revision: number }>(
          "INSERT INTO larkmesh.admin_policy (id, settings) VALUES (1, $1) ON CONFLICT DO NOTHING RETURNING revision", [settings],
        )
      : await this.database.query<{ revision: number }>(
          `UPDATE larkmesh.admin_policy SET settings = $1, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = 1 AND revision = $2 RETURNING revision`, [settings, revision],
        );
    return result.rows[0] && { revision: result.rows[0].revision, settings };
  }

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
