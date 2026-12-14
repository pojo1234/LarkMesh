import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { stableId } from "../storage.js";

/** 使用独占创建实现单实例消息幂等；已存在表示该 message_id 已处理。 */
export async function claimMessage(dedupDir: string, messageId: string): Promise<boolean> {
  const path = messageClaimPath(dedupDir, messageId);
  try {
    const handle = await open(path, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ messageId, claimedAt: new Date().toISOString() }));
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** 失败时释放幂等占位，允许飞书重投或用户重试。 */
export async function releaseMessage(dedupDir: string, messageId: string): Promise<void> {
  await rm(messageClaimPath(dedupDir, messageId), { force: true });
}

const messageClaimPath = (dedupDir: string, messageId: string): string =>
  join(dedupDir, `${stableId(messageId)}.json`);

export type EventType = "message" | "bot_added" | "wecom_message" | "wecom_enter_chat" | "dingtalk_message";

export interface EventClaimRepository {
  claim(key: string, type: EventType): Promise<boolean>;
  complete(key: string): Promise<void>;
  release(key: string, error?: unknown): Promise<void>;
}

/** 文件幂等实现仅用于迁移前数据兼容和单元测试。 */
export class FileEventClaimStore implements EventClaimRepository {
  constructor(private readonly directory: string) {}

  claim(key: string): Promise<boolean> {
    return claimMessage(this.directory, key);
  }

  async complete(): Promise<void> {}

  release(key: string): Promise<void> {
    return releaseMessage(this.directory, key);
  }
}

/** PostgreSQL 事件幂等；十分钟租约允许实例中断后的飞书重投重新领取。 */
export class PostgresEventClaimStore implements EventClaimRepository {
  constructor(private readonly pool: Pool) {}

  async claim(key: string, type: EventType): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO larkmesh.feishu_event_claim
         (claim_key, event_type, process_status, claimed_at, lease_expires_at, updated_at)
       VALUES ($1, $2, 'processing', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + INTERVAL '10 minutes', CURRENT_TIMESTAMP)
       ON CONFLICT (claim_key) DO UPDATE SET
         event_type = EXCLUDED.event_type, process_status = 'processing',
         claimed_at = CURRENT_TIMESTAMP, lease_expires_at = EXCLUDED.lease_expires_at,
         completed_at = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE larkmesh.feishu_event_claim.process_status = 'failed'
          OR (larkmesh.feishu_event_claim.process_status = 'processing'
              AND larkmesh.feishu_event_claim.lease_expires_at < CURRENT_TIMESTAMP)
       RETURNING claim_key`,
      [key, type],
    );
    return result.rowCount === 1;
  }

  async complete(key: string): Promise<void> {
    await this.pool.query(
      `UPDATE larkmesh.feishu_event_claim SET
         process_status = 'completed', completed_at = CURRENT_TIMESTAMP,
         lease_expires_at = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE claim_key = $1`,
      [key],
    );
  }

  async release(key: string, error?: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : "事件处理失败";
    await this.pool.query(
      `UPDATE larkmesh.feishu_event_claim SET
         process_status = 'failed', lease_expires_at = NULL, error_message = $2, updated_at = CURRENT_TIMESTAMP
       WHERE claim_key = $1`,
      [key, message.slice(0, 2_000)],
    );
  }
}
