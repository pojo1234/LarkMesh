import { loadDatabaseConfig } from "../packages/core/src/config.js";
import { openDatabase } from "../packages/database/src/index.js";

const config = loadDatabaseConfig();
const db = await openDatabase(config, true);
await db.end();
console.info(config.databaseDriver, "数据库已就绪");
