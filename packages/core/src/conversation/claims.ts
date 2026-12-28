/** 以渠道事件键领取处理权，防止回调重投产生重复回复。 */
import type { ChannelPlatform } from "../channels/channel.js";
import type { Queryable } from "../../../database/src/types.js";

/** 飞书沿用原始消息 ID，其余渠道以机器人身份隔离去重记录。 */
export function messageClaimKey(platform: ChannelPlatform, botId: string, messageId: string) {
  return platform !== "feishu" && botId ? `${platform}:${botId}:${messageId}` : messageId;
}

/** 保留已有的飞书事件类型和各渠道的消息类型。 */
export function messageClaimType(platform: ChannelPlatform) {
  return platform === "feishu" ? "message" : `${platform}_message` as const;
}

/** 生成企微进会话去重键。 */
export function wecomEnterChatClaimKey(botId: string, chatId: string, userid: string): string {
  return `wecom:${botId}:enter:${chatId}:${userid}`;
}

type EventType = "message" | "bot_added" | "wecom_message" | "wecom_enter_chat" | "dingtalk_message";

export interface EventClaimRepository {
  claim(key: string, type: EventType): Promise<boolean>;
  complete(key: string): Promise<void>;
  release(key: string, error?: unknown): Promise<void>;
}

/** 消息、进群和进入会话共用领取规则。重复事件直接跳过，失败时允许平台重投。 */
export async function handleClaimedEvent(
  store: EventClaimRepository, key: string, type: EventType, handle: () => Promise<void>,
): Promise<void> {
  if (!(await store.claim(key, type))) return;
  try {
    await handle();
    await store.complete(key);
  } catch (error) {
    await store.release(key, error);
    throw error;
  }
}

/** PostgreSQL 事件幂等；十分钟租约允许实例中断后的渠道重投重新领取。 */
export class PostgresEventClaimStore implements EventClaimRepository {
  /** 借助共享数据库在不同回调间协调事件领取。 */
  constructor(private readonly pool: Queryable) {}

  /** 尝试取得处理权，遇到已处理或仍在处理的事件时跳过。 */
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

  /** 确认处理成功，保留去重记录以拦截重投。 */
  async complete(key: string): Promise<void> {
    await this.pool.query(
      `UPDATE larkmesh.feishu_event_claim SET
         process_status = 'completed', completed_at = CURRENT_TIMESTAMP,
         lease_expires_at = NULL, error_message = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE claim_key = $1`,
      [key],
    );
  }

  /** 解除失败事件的占用，允许后续重试。 */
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
