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
    // 关闭监听时仍在响应的连接，随后可能被 Chromium 放回长连接池。
    // 仅回收已空闲的连接，保留执行中的请求直到完成或达到关停期限。
    const idle = setInterval(() => server.closeIdleConnections(), 100);
    idle.unref();
    const closed = new Promise<void>(done => server.close(() => {
      clearInterval(idle);
      done();
    }));
    void Promise.allSettled([closed, Promise.resolve().then(stopRuntime)]).then(async results => {
      await closeDatabase();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }).then(resolve, reject).finally(() => clearTimeout(deadline));
  });
}
