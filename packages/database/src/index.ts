import { databaseDirectory, type StorageConfig } from "../../shared/src/storage.js";
import { migrate } from "./migration.js";
import { createDatabase, postgresDatabase } from "./postgres.js";
import type { Database, Queryable } from "./types.js";

export async function openDatabase(config: StorageConfig, initialize = false): Promise<Database> {
  const db = config.databaseDriver === "postgres"
    ? postgresDatabase(createDatabase(config.databaseUrl, config.databaseSslMode))
    : await (await import("./pglite.js")).embeddedDatabase(databaseDirectory(config.dataDir));
  try {
    if (initialize || config.databaseDriver === "pglite") await migrate(db, config.databaseDriver);
    await verifyDatabase(db);
    return db;
  } catch (error) {
    await db.end();
    throw error;
  }
}

export async function verifyDatabase(db: Queryable): Promise<void> {
  await db.query("SELECT 1 FROM larkmesh.conversation_binding LIMIT 1");
}
