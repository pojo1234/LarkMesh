import { PGlite, type Transaction as EmbeddedTransaction } from "@electric-sql/pglite";
import { mkdir, lstat } from "node:fs/promises";
import { lock } from "proper-lockfile";
import type { Database, Queryable } from "./types.js";

function queries(session: Pick<EmbeddedTransaction, "query">): Queryable {
  return {
    async query<T>(sql: string, params?: unknown[]) {
      const result = await session.query<T>(sql, params);
      return { rows: result.rows, rowCount: result.rowCount ?? result.affectedRows ?? null };
    },
  };
}

/** 仅一个进程可打开同一目录。使用引擎原生事务，避免并发请求进入另一请求的事务。 */
export async function embeddedDatabase(directory: string): Promise<Database> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error("PGlite 数据库目录不能为符号链接");
  const release = await lock(directory, { stale: 60_000 }).catch(error => {
    if (error.code === "ELOCKED") throw new Error("PGlite 数据库已被占用，请关闭其他实例或在异常退出一分钟后重试");
    throw error;
  });
  try {
    const db = await PGlite.create(directory);
    return {
      ...queries(db),
      transaction: run => db.transaction(tx => run({
        ...queries(tx),
        async exec(script) { await tx.exec(script); },
      })),
      async end() {
        await db.close();
        await release();
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
