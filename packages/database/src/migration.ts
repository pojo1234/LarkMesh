import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Database } from "./types.js";

/** 服务端只显式初始化空库。嵌入版独占目录，启动时按顺序补齐已记录版本后的脚本。 */
export async function migrate(db: Database, driver: "postgres" | "pglite") {
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
  const files = (await readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
  if (!files.includes("005_create_config.sql")) throw new Error("缺少数据库初始化脚本");
  await db.transaction(async tx => {
    if (driver === "postgres") await tx.query("SELECT pg_advisory_xact_lock(1279349579)");
    const existing = await tx.query("SELECT 1 FROM pg_namespace WHERE nspname = 'larkmesh'");
    let applied: string[] = [];
    if (existing.rows.length) {
      if (driver === "postgres") throw new Error("larkmesh schema 已存在；请核对已应用迁移，不要重复初始化。");
      const history = await tx.query<{ name: string }>("SELECT name FROM larkmesh.schema_migration ORDER BY name");
      applied = history.rows.map(row => row.name);
      if (!applied.length || applied.some((name, i) => name !== files[i])) {
        throw new Error("PGlite 迁移记录与当前版本不匹配，请检查应用版本和备份");
      }
    }
    for (const name of files.slice(applied.length)) {
      const sql = await readFile(join(directory, name), "utf8");
      await tx.exec(sql.replace(/^BEGIN;\s*/i, "").replace(/COMMIT;\s*$/i, ""));
      if (name === "005_create_config.sql") {
        await tx.exec("DROP TABLE larkmesh.admin_policy");
        // 只为刚建表的默认助手设定新名称，历史 SQL 与已有用户的设置保持原样。
        await tx.query(`UPDATE larkmesh.service_config
          SET config = jsonb_set(config, '{name}', '"松雀"') WHERE section = 'assistant'`);
      }
    }
    if (driver === "pglite") {
      if (!applied.length) await tx.exec("CREATE TABLE larkmesh.schema_migration (name text PRIMARY KEY)");
      for (const name of files.slice(applied.length)) {
        await tx.query("INSERT INTO larkmesh.schema_migration(name) VALUES ($1)", [name]);
      }
    }
  });
}
