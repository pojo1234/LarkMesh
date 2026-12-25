/** 在空数据库中按文件名顺序应用建表脚本，已初始化的实例不会重复执行。 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadDatabaseConfig } from "../src/config.js";
import { createDatabase } from "../src/database.js";

// 只初始化空 schema，避免重复执行或在已有部署上误应用全部建表脚本。
const config = loadDatabaseConfig();
const pool = createDatabase(config.databaseUrl, config.databaseSslMode);
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(1279349579)");
  const existing = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'larkmesh'");
  if (existing.rowCount) throw new Error("larkmesh schema 已存在；请核对已应用迁移，不要重复初始化。");
  const directory = new URL("../db/migrations/", import.meta.url);
  for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(name, directory), "utf8");
    // 初始脚本自带事务边界；在同一个外层事务中提交全部 schema。
    await client.query(sql.replace(/^BEGIN;\s*/i, "").replace(/COMMIT;\s*$/i, ""));
    console.info(`Applied ${fileURLToPath(new URL(name, directory))}`);
  }
  // 新库的 004 仅创建空策略表，升级库保留原表用于回滚。
  await client.query("DROP TABLE larkmesh.admin_policy");
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}
