import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { createShutdown } from "../src/shutdown.js";

test("repeated shutdown signals close each component only once", async () => {
  let stops = 0;
  let disconnects = 0;
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const code = await new Promise<number>((resolve) => {
    const stop = createShutdown(server, async () => { stops++; }, async () => { disconnects++; }, 1000, resolve);
    stop();
    stop();
  });
  assert.equal(code, 0);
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
  const code = new Promise<number>((resolve) => {
    createShutdown(server, () => pending, async () => { closed = true; }, 1000, resolve)();
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(server.listening, false);
  assert.equal(closed, false);
  finish();
  assert.equal(await code, 0);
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
  const codes: number[] = [];
  await new Promise<void>((resolve) => {
    createShutdown(server, async () => {}, async () => {}, 30, (code) => {
      codes.push(code);
      resolve();
    })();
  });
  await finished;
  assert.deepEqual(codes, [1]);
});
