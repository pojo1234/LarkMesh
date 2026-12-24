/** 协调进程退出时的 HTTP 停服、渠道断开和数据库连接释放。 */
import type { Server } from "node:http";

/** 拒绝重复关停并为 HTTP 请求、消息和定时任务留出有限的收尾时间。 */
export function createShutdown(
  server: Server,
  stopRuntime: () => Promise<void>,
  closeDatabase: () => Promise<void>,
  graceMs = 30_000,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;
  return () => {
    if (shuttingDown) return;
    shuttingDown = true;
    let finished = false;
    /** 正常关闭和超时退出只允许一个分支执行。 */
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      exit(code);
    };
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      console.warn("关停等待超时，已断开剩余 HTTP 连接。");
      finish(1);
    }, graceMs);
    deadline.unref();

    const httpClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    void Promise.allSettled([httpClosed, Promise.resolve().then(stopRuntime)]).then(async ([, runtime]) => {
      if (runtime.status === "rejected") console.error("关闭运行组件失败。");
      try {
        await closeDatabase();
        finish(runtime.status === "rejected" ? 1 : 0);
      } catch {
        console.error("关闭数据库连接池失败。");
        finish(1);
      }
    });
  };
}
