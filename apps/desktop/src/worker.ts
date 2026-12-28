import type { WorkerCommand, WorkerEvent } from "../../../packages/shared/src/desktop.js";
import { startRuntime } from "../../../packages/core/src/runtime.js";

const send = (message: WorkerEvent) => process.parentPort.postMessage(message);
let runtime: ReturnType<typeof startRuntime> | undefined;
process.parentPort.on("message", async ({ data }: { data: WorkerCommand }) => {
  if (data.type === "stop") {
    try { await (await runtime)?.stop(); process.exit(0); }
    catch { process.exit(1); }
  }
  if (runtime || data.type !== "start") return;
  try {
    runtime = startRuntime({
      host: "127.0.0.1", port: 0, databaseDriver: "pglite", dataDir: data.dataDir,
    }, { token: data.token, onNotification: (id,title)=>send({type:"notice",id,title}), onAccessRequest: () => send({ type: "access" }) });
    const { port, workspace } = await runtime;
    send({ type: "ready", port, workspace });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    const message = /^(PGlite |工作目录|记忆迁移|Workspace )/.test(reason) ? reason : "无法启动本地服务，请检查数据目录与数据库版本。";
    send({ type: "failed", message });
  }
});
