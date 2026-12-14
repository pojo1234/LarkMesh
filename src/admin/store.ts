import type { Pool } from "pg";
import type { ChannelPlatform } from "../conversation/channel.js";
import { defaultPolicy, validatePolicy, type Policy } from "./policy.js";

export interface PolicySnapshot {
  revision: number;
  settings: Policy;
}

export interface Activity {
  channel?: ChannelPlatform;
  scope?: string;
  reference?: string;
  kind: "message" | "tool" | "scheduled" | "admin";
  operation: string;
  status: "completed" | "failed" | "denied";
  durationMs?: number;
}

export class AdminStore {
  constructor(private readonly database: Pool) {}

  async loadPolicy(): Promise<PolicySnapshot> {
    const { rows } = await this.database.query<{ revision: number; settings: unknown }>(
      "SELECT revision, settings FROM larkmesh.admin_policy WHERE id = 1",
    );
    const current = rows[0];
    return current ? { revision: current.revision, settings: validatePolicy(current.settings) }
      : { revision: 0, settings: defaultPolicy() };
  }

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

  record(event: Activity): void {
    void this.database.query(
      `INSERT INTO larkmesh.admin_activity (channel, scope, reference, kind, operation, status, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [event.channel, event.scope?.slice(0, 512), event.reference?.slice(0, 512),
        event.kind, event.operation.slice(0, 100), event.status, event.durationMs],
    ).catch(() => console.warn("管理后台运行记录写入失败"));
  }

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

  async jobRuns(jobId: string) {
    const { rows } = await this.database.query(
      `SELECT id, execution_status AS status, scheduled_at AS "scheduledAt", started_at AS "startedAt",
        completed_at AS "completedAt", COALESCE(jsonb_array_length(delivery -> 'messages'), 0) AS deliveries,
        CASE WHEN execution_status = 'failed' THEN left(error_message, 500) END AS error
       FROM larkmesh.automation_run WHERE job_id = $1 ORDER BY started_at DESC LIMIT 20`, [jobId],
    );
    return rows.map((row) => ({
      ...row,
      error: typeof row.error === "string" ? row.error.replace(/https?:\/\/\S+|(?:bearer|token|secret|api[_-]?key)[=: ]+\S+/gi, "[已隐藏]") : null,
    }));
  }
}
