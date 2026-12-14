import type { Server } from "node:http";

/** 拒绝重复关停并为 HTTP 请求与数据库连接留出有限的收尾时间。 */
export function createShutdown(
  server: Server,
  stops: Array<() => void>,
  closeDatabase: () => Promise<void>,
  graceMs = 5000,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;
  return () => {
    if (shuttingDown) return;
    shuttingDown = true;
    let finished = false;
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

    let stopFailed = false;
    for (const stop of stops) {
      try { stop(); }
      catch {
        stopFailed = true;
        console.error("关闭运行组件失败。");
      }
    }
    server.close(() => {
      void Promise.resolve().then(closeDatabase).then(
        () => finish(stopFailed ? 1 : 0),
        () => { console.error("关闭数据库连接池失败。"); finish(1); },
      );
    });
  };
}
