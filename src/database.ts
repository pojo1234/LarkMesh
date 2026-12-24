/** 管理运行时的 PostgreSQL 连接和启动检查。 */
import { Pool } from "pg";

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

/** 启动前确认数据库可连接且具备会话表的读取权限。 */
export async function verifyDatabase(pool: Pool): Promise<void> {
  await pool.query("SELECT 1 FROM larkmesh.conversation_binding LIMIT 1");
}
