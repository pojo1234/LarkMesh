import { Pool } from "pg";
import type { Database } from "./types.js";

/** 创建 Runtime 共享数据库连接池；连接失败由启动流程直接暴露，避免退回本地文件造成状态分叉。 */
export function createDatabase(connectionString: string, sslMode: "require" | "disable" = "require"): Pool {
  return new Pool({
    connectionString,
    // 生产默认校验证书；仅为可信本地开发数据库显式关闭 TLS。
    ssl: sslMode === "disable" ? false : { rejectUnauthorized: true },
    max: 5,
    connectionTimeoutMillis: 8_000,
  });
}

export function postgresDatabase(pool: Pool): Database {
  return {
    query: (sql, params) => pool.query(sql, params),
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const value = await run({
          query: (sql, params) => client.query(sql, params),
          async exec(script) { await client.query(script); },
        });
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    end: () => pool.end(),
  };
}
