import { Pool } from "pg";

/** 创建 Runtime 共享数据库连接池；连接失败由启动流程直接暴露，避免退回本地文件造成状态分叉。 */
export function createDatabase(connectionString: string): Pool {
  return new Pool({
    connectionString,
    ssl: { rejectUnauthorized: true },
    max: 5,
  });
}

export async function verifyDatabase(pool: Pool): Promise<void> {
  await pool.query("SELECT 1 FROM larkmesh.conversation_binding LIMIT 1");
}
