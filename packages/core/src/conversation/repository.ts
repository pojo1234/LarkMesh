/** 保存会话与 Pi 历史文件的绑定，按代次隔离重置前后的会话。 */
import type { Queryable } from "../../../database/src/types.js";
import { WriteQueue } from "../storage.js";
import type { ChatMode } from "../channels/channel.js";

export interface SessionBinding {
  scope: string;
  sessionId: string;
  sessionFile?: string;
  generation: number;
  updatedAt: string;
}

export interface ConversationRepository {
  readonly sessions: WriteQueue;
  ensureBinding(scope: string): Promise<SessionBinding>;
  resetBinding(scope: string): Promise<SessionBinding>;
  writeBinding(binding: SessionBinding): Promise<void>;
  readChatMode(chatId: string): Promise<ChatMode | undefined>;
  writeChatMode(chatId: string, mode: ChatMode): Promise<void>;
}

/** 聊天与外部结果写入都在队列内恢复并提交绑定。无模型会话的提示不能覆盖已有历史。 */
export function runInSession<T extends { sessionId?: string; sessionFile?: string }>(
  store: ConversationRepository, scope: string, run: (file?: string) => Promise<T>, signal?: AbortSignal,
  tryJoin?: () => Promise<T | undefined>,
): Promise<T> {
  return store.sessions.run(scope, async () => {
    signal?.throwIfAborted();
    const binding = await store.ensureBinding(scope);
    signal?.throwIfAborted();
    const result = await run(binding.sessionFile);
    signal?.throwIfAborted();
    if (result.sessionId) {
      await store.writeBinding({
        ...binding, sessionId: result.sessionId, sessionFile: result.sessionFile, updatedAt: new Date().toISOString(),
      });
    }
    return result;
  }, tryJoin);
}

type BindingRow = {
  scope: string;
  session_id: string;
  session_file: string | null;
  generation: number;
  updated_at: Date;
};

/** 将数据库空值和时间转换为运行时绑定格式。 */
const bindingFromRow = (row: BindingRow): SessionBinding => ({
  scope: row.scope,
  sessionId: row.session_id,
  ...(row.session_file ? { sessionFile: row.session_file } : {}),
  generation: row.generation,
  updatedAt: row.updated_at.toISOString(),
});

/** 持久化渠道会话与飞书群模式，按代次保护重置后的绑定。 */
export class PostgresConversationStore implements ConversationRepository {
  readonly sessions = new WriteQueue();

  /** 绑定和群模式共用连接池，会话队列随仓库实例共享。 */
  constructor(private readonly pool: Queryable) {}

  /** 只读查询当前绑定，未开始的会话返回空值。 */
  async readBinding(scope: string): Promise<SessionBinding | undefined> {
    const result = await this.pool.query<BindingRow>(
      "SELECT scope, session_id, session_file, generation, updated_at FROM larkmesh.conversation_binding WHERE scope = $1",
      [scope],
    );
    return result.rows[0] ? bindingFromRow(result.rows[0]) : undefined;
  }

  /** 已有会话只读一次，首次创建发生并发冲突时重新读取胜出的绑定。 */
  async ensureBinding(scope: string): Promise<SessionBinding> {
    const existing = await this.readBinding(scope);
    if (existing) return existing;
    const result = await this.pool.query<BindingRow>(
      `INSERT INTO larkmesh.conversation_binding (scope, session_id)
       VALUES ($1, 'pending') ON CONFLICT (scope) DO NOTHING
       RETURNING scope, session_id, session_file, generation, updated_at`,
      [scope],
    );
    return result.rows[0] ? bindingFromRow(result.rows[0]) : (await this.readBinding(scope))!;
  }

  /** 原子递增代次并清空旧文件路径，同一会话下一轮重新开始。 */
  async resetBinding(scope: string): Promise<SessionBinding> {
    const result = await this.pool.query<BindingRow>(
      `INSERT INTO larkmesh.conversation_binding (scope, session_id, generation)
       VALUES ($1, 'pending', 1)
       ON CONFLICT (scope) DO UPDATE SET
         session_id = 'pending', session_file = NULL,
         generation = larkmesh.conversation_binding.generation + 1,
         updated_at = CURRENT_TIMESTAMP
       RETURNING scope, session_id, session_file, generation, updated_at`,
      [scope],
    );
    return bindingFromRow(result.rows[0]!);
  }

  /** 拒绝旧代次的迟到写入，防止重置后恢复历史。 */
  async writeBinding(binding: SessionBinding): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.conversation_binding
         (scope, session_id, session_file, generation, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (scope) DO UPDATE SET
         session_id = EXCLUDED.session_id, session_file = EXCLUDED.session_file,
         generation = EXCLUDED.generation, updated_at = EXCLUDED.updated_at
       WHERE larkmesh.conversation_binding.generation <= EXCLUDED.generation`,
      [binding.scope, binding.sessionId, binding.sessionFile ?? null, binding.generation, binding.updatedAt],
    );
  }

  /** 读取已缓存的飞书群模式，避免每轮查询渠道。 */
  async readChatMode(chatId: string): Promise<ChatMode | undefined> {
    const result = await this.pool.query<{ chat_mode: ChatMode }>(
      "SELECT chat_mode FROM larkmesh.feishu_chat WHERE chat_id = $1",
      [chatId],
    );
    return result.rows[0]?.chat_mode;
  }

  /** 持久化已确认的普通群或话题群模式。 */
  async writeChatMode(chatId: string, mode: ChatMode): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.feishu_chat (chat_id, chat_mode) VALUES ($1, $2)
       ON CONFLICT (chat_id) DO UPDATE SET chat_mode = EXCLUDED.chat_mode, updated_at = CURRENT_TIMESTAMP`,
      [chatId, mode],
    );
  }
}
