import type { Server } from "node:http";

/** 多次停止共享同一个结果。程序退出由服务端或桌面进程决定。 */
export function createStop(server: Server, stopRuntime: () => Promise<void>,
  closeDatabase: () => Promise<void>, graceMs = 30_000) {
  let pending: Promise<void> | undefined;
  return () => pending ??= new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      reject(new Error("关停等待超时，已断开剩余 HTTP 连接"));
    }, graceMs);
    deadline.unref();
    const closed = new Promise<void>(done => server.close(() => done()));
    void Promise.allSettled([closed, Promise.resolve().then(stopRuntime)]).then(async results => {
      await closeDatabase();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }).then(resolve, reject).finally(() => clearTimeout(deadline));
  });
}
