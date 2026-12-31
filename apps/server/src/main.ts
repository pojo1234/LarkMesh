import { startRuntime } from "../../../packages/core/src/runtime.js";
import { loadEnvConfig } from "../../../packages/core/src/config.js";
import { join } from "node:path";

const preview = process.argv.includes("--preview");
if (preview) process.env.DOFINCH_DEFAULT_WORKSPACE = join(".data", "preview", "workspace");
const config = loadEnvConfig(preview ? {
  DATABASE_DRIVER: "pglite", DOFINCH_DATA_DIR: ".data/preview/runtime", PORT: process.env.PORT ?? "8081",
} : process.env);
const runtime = await startRuntime(config);
console.info(`松雀 DoFinch listening on ${config.host}:${runtime.port}`, { database: config.databaseDriver, dataDir: config.dataDir });

function shutdown() {
  void runtime.stop().then(() => process.exit(0), error => {
    console.error("停止服务失败", error);
    process.exit(1);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
