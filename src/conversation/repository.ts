import { join } from "node:path";
import type { Pool } from "pg";
import { atomicWrite, readJson, stableId, type DataPaths } from "../storage.js";

import type { ChatMode } from "../feishu/types.js";

export interface SessionBinding {
  scope: string;
  sessionId: string;
  sessionFile?: string;
  generation: number;
  updatedAt: string;
}

export interface ConversationRepository {
  readBinding(scope: string): Promise<SessionBinding | undefined>;
  ensureBinding(scope: string): Promise<SessionBinding>;
  resetBinding(scope: string): Promise<SessionBinding>;
  writeBinding(binding: SessionBinding): Promise<void>;
  readChatMode(chatId: string): Promise<ChatMode | undefined>;
  writeChatMode(chatId: string, mode: ChatMode): Promise<void>;
}

/** 持久化飞书逻辑 scope 到 Pi JSONL Session 的绑定及群模式缓存。 */
export class ConversationStore implements ConversationRepository {
  constructor(private readonly paths: DataPaths) {}

  readBinding(scope: string): Promise<SessionBinding | undefined> {
    return readJson<SessionBinding>(this.bindingPath(scope));
  }

  /** 读取现有 binding；首次会话先写 pending，待模型返回真实 Session 信息后覆盖。 */
  async ensureBinding(scope: string): Promise<SessionBinding> {
    const existing = await this.readBinding(scope);
    if (existing) return existing;
    const binding: SessionBinding = {
      scope,
      sessionId: "pending",
      generation: 0,
      updatedAt: new Date().toISOString(),
    };
    await this.writeBinding(binding);
    return binding;
  }

  /** 递增 generation 并清空 Session 文件，实现 /new 但保留共享记忆。 */
  async resetBinding(scope: string): Promise<SessionBinding> {
    const current = await this.readBinding(scope);
    const binding: SessionBinding = {
      scope,
      sessionId: "pending",
      generation: (current?.generation ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.writeBinding(binding);
    return binding;
  }

  writeBinding(binding: SessionBinding): Promise<void> {
    return atomicWrite(this.bindingPath(binding.scope), JSON.stringify(binding, null, 2));
  }

  readChatMode(chatId: string): Promise<ChatMode | undefined> {
    return readJson<ChatMode>(join(this.paths.chats, `${stableId(chatId)}.json`));
  }

  writeChatMode(chatId: string, mode: ChatMode): Promise<void> {
    return atomicWrite(join(this.paths.chats, `${stableId(chatId)}.json`), JSON.stringify(mode));
  }

  private bindingPath(scope: string): string {
    return join(this.paths.bindings, `${stableId(scope)}.json`);
  }
}

type BindingRow = {
  scope: string;
  session_id: string;
  session_file: string | null;
  generation: number;
  updated_at: Date;
};

const bindingFromRow = (row: BindingRow): SessionBinding => ({
  scope: row.scope,
  sessionId: row.session_id,
  ...(row.session_file ? { sessionFile: row.session_file } : {}),
  generation: row.generation,
  updatedAt: row.updated_at.toISOString(),
});

/** PostgreSQL 会话仓库；部署运行时只使用该实现，本地文件实现仅保留给迁移和单元测试。 */
export class PostgresConversationStore implements ConversationRepository {
  constructor(private readonly pool: Pool) {}

  async readBinding(scope: string): Promise<SessionBinding | undefined> {
    const result = await this.pool.query<BindingRow>(
      "SELECT scope, session_id, session_file, generation, updated_at FROM larkmesh.conversation_binding WHERE scope = $1",
      [scope],
    );
    return result.rows[0] ? bindingFromRow(result.rows[0]) : undefined;
  }

  async ensureBinding(scope: string): Promise<SessionBinding> {
    await this.pool.query(
      `INSERT INTO larkmesh.conversation_binding (scope, session_id)
       VALUES ($1, 'pending') ON CONFLICT (scope) DO NOTHING`,
      [scope],
    );
    return (await this.readBinding(scope))!;
  }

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

  async writeBinding(binding: SessionBinding): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.conversation_binding
         (scope, session_id, session_file, generation, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (scope) DO UPDATE SET
         session_id = EXCLUDED.session_id, session_file = EXCLUDED.session_file,
         generation = EXCLUDED.generation, updated_at = EXCLUDED.updated_at`,
      [binding.scope, binding.sessionId, binding.sessionFile ?? null, binding.generation, binding.updatedAt],
    );
  }

  async readChatMode(chatId: string): Promise<ChatMode | undefined> {
    const result = await this.pool.query<{ chat_mode: ChatMode }>(
      "SELECT chat_mode FROM larkmesh.feishu_chat WHERE chat_id = $1",
      [chatId],
    );
    return result.rows[0]?.chat_mode;
  }

  async writeChatMode(chatId: string, mode: ChatMode): Promise<void> {
    await this.pool.query(
      `INSERT INTO larkmesh.feishu_chat (chat_id, chat_mode) VALUES ($1, $2)
       ON CONFLICT (chat_id) DO UPDATE SET chat_mode = EXCLUDED.chat_mode, updated_at = CURRENT_TIMESTAMP`,
      [chatId, mode],
    );
  }
}
