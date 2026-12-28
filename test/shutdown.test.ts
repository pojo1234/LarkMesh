import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { createStop } from "../packages/core/src/shutdown.js";

test("repeated shutdown signals close each component only once", async () => {
  let stops = 0;
  let disconnects = 0;
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = createStop(server, async () => { stops++; }, async () => { disconnects++; }, 1000);
  await Promise.all([stop(), stop()]);
  assert.equal(stops, 1);
  assert.equal(disconnects, 1);
});

test("停机等待运行中的消息结束后再关闭数据库", async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  let closed = false;
  const stopped = createStop(server, () => pending, async () => { closed = true; }, 1000)();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(server.listening, false);
  assert.equal(closed, false);
  finish();
  await stopped;
  assert.equal(closed, true);
});

test("shutdown has a deadline when an HTTP connection never finishes", async (t) => {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = connect(address.port, "127.0.0.1");
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const received = once(server, "request");
  socket.write("GET /admin HTTP/1.1\r\nHost: localhost\r\n\r\n");
  await received;
  const finished = once(socket, "close");
  const stop = createStop(server, async () => {}, async () => {}, 30);
  await assert.rejects(stop(), /超时/);
  await finished;
});

test("关停期间完成的后台页面请求不会被浏览器长连接拖到超时", async (t) => {
  const server = createServer();
  server.keepAliveTimeout = 60000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const socket = connect(address.port, "127.0.0.1");
  t.after(() => socket.destroy());
  await once(socket, "connect");
  const received = once(server, "request");
  socket.write("GET /admin HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
  const [,response] = await received;
  const result = once(socket, "data");
  const stop = createStop(server, async () => {}, async () => {}, 2000)();
  response.end("ok");
  assert.match(String((await result)[0]), /200 OK/);
  await stop;
});
