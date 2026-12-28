import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createAdminHandler, isLocalAdminRequest } from "../packages/core/src/admin/http.js";
import { accessFor, defaultPolicy, validatePolicy } from "../packages/core/src/admin/policy.js";
import { ChannelLifecycle } from "../packages/core/src/channels/lifecycle.js";

test("渠道开关与白名单独立，旧的工具权限配置会被忽略", () => {
  const policy = defaultPolicy();
  policy.feishu = { mode: "restricted", users: ["alice"], chats: ["room"] };
  const alice = { platform: "feishu", chatId: "room", senderOpenId: "alice" } as const;
  assert.equal(accessFor(policy, alice), true);
  assert.equal(accessFor(policy, { ...alice, senderOpenId: "bob" }), false);
  assert.equal(accessFor(policy, { ...alice, chatId: "room-2" }), false);
  policy.feishu.enabled = false;
  assert.equal(accessFor(policy, alice), false);
  const migrated = validatePolicy({
    ...policy, feishu: { mode: "paused", users: ["alice"], chats: ["room"], tools: ["query"], chatTools: {} },
  });
  assert.deepEqual(migrated.feishu, { mode: "restricted", enabled: false, users: ["alice"], chats: ["room"] });
  migrated.feishu.enabled = true;
  assert.equal(accessFor(migrated, alice), true);
});

test("关闭并重开渠道会创建新连接，旧回调不可继续处理消息", async () => {
  let stops = 0;
  let starts = 0;
  const errors: string[] = [];
  const registry = new ChannelLifecycle((channel) => errors.push(channel));
  const create = () => ({ stop() { stops++; } });
  let oldConnectionIsCurrent: (() => boolean) | undefined;
  registry.enable("feishu", create, (_gateway, current) => { starts++; oldConnectionIsCurrent = current; });
  registry.enable("feishu", create, () => { starts++; });
  await Promise.resolve();
  const first = registry.get("feishu");
  assert.ok(first);
  assert.equal(starts, 1);
  assert.equal(oldConnectionIsCurrent?.(), true);
  registry.disable("feishu");
  registry.disable("feishu");
  assert.equal(stops, 1);
  assert.equal(oldConnectionIsCurrent?.(), false);
  registry.enable("feishu", create, (_gateway, current) => {
    starts++;
    assert.equal(current(), true);
  });
  await Promise.resolve();
  assert.notEqual(registry.get("feishu"), first);
  assert.equal(starts, 2);
  assert.deepEqual(errors, []);
});

test("管理 API 允许本机免登录并检查配置版本", async (t) => {
  let snapshot = { revision: 0, settings: defaultPolicy() };
  const calls: string[] = [];
  let savedId = "";
  const handler = createAdminHandler({
    canEnable: (channel) => channel !== "dingtalk",
    botSettings: {
      describe: () => ({ id: savedId, hasSecret: Boolean(savedId) }),
      async save(_channel, input) {
        assert.equal(input.secret, "secret-value");
        savedId = String(input.id);
        return { id: savedId, hasSecret: true };
      },
    },
    store: {
      async savePolicy(settings, revision) {
        if (revision !== snapshot.revision) return;
        return { revision: revision + 1, settings };
      },
      record(event) { calls.push(event.operation); },
      async activity() { return []; },
      async jobRuns() { return []; },
    },
    jobs: { async listJobs() { return []; }, async readJob() { return undefined; } },
    service: { async mutateAsAdmin(_action, job) { return job; } },
    snapshot: () => snapshot,
    apply: (updated) => { snapshot = updated; },
    runtime: () => ({ online: true }),
  });
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => { if (!handled) res.writeHead(404).end(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const local = await fetch(`${origin}/admin/api/policy`);
  assert.equal(local.status, 200);
  const foreignOrigin = await fetch(`${origin}/admin/api/policy`, { headers: { origin: "https://external.example" } });
  assert.equal(foreignOrigin.status, 403);
  const forwarded = await fetch(`${origin}/admin`, { headers: { "x-forwarded-for": "192.0.2.20" } });
  assert.equal(forwarded.status, 403);
  const page = await fetch(`${origin}/admin`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const updated = defaultPolicy();
  updated.wecom.enabled = false;
  const save = () => fetch(`${origin}/admin/api/policy`, {
    method: "PUT", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ revision: 0, settings: updated }),
  });
  assert.equal((await save()).status, 200);
  assert.equal(snapshot.settings.wecom.enabled, false);
  assert.equal((await save()).status, 409);
  const missingCredentials = structuredClone(snapshot.settings);
  missingCredentials.dingtalk.enabled = true;
  const rejected = await fetch(`${origin}/admin/api/policy`, {
    method: "PUT", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ revision: snapshot.revision, settings: missingCredentials }),
  });
  assert.equal(rejected.status, 400);
  const saved = await fetch(`${origin}/admin/api/channels/feishu/credentials`, {
    method: "PUT", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ id: "cli_local", secret: "secret-value" }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { id: "cli_local", hasSecret: true });
  const loaded = await fetch(`${origin}/admin/api/channels/feishu/credentials`);
  assert.deepEqual(await loaded.json(), { id: "cli_local", hasSecret: true });
  assert.deepEqual(calls, ["policy_saved", "bot_config_saved"]);
});

test("无登录后台拒绝非回环来源、外部 Host 和跨站请求", () => {
  const request = (address: string, headers: Record<string, string>) => ({
    headers, socket: { remoteAddress: address } as import("node:net").Socket,
  });
  assert.equal(isLocalAdminRequest(request("::ffff:127.0.0.1", { host: "localhost:8080" })), true);
  assert.equal(isLocalAdminRequest(request("::1", { host: "[::1]:8080" })), true);
  assert.equal(isLocalAdminRequest(request("192.0.2.10", { host: "localhost:8080" })), false);
  assert.equal(isLocalAdminRequest(request("127.0.0.1", { host: "external.example:8080" })), false);
  assert.equal(isLocalAdminRequest(request("127.0.0.1", { host: "localhost:8080", "sec-fetch-site": "cross-site" })), false);
  assert.equal(isLocalAdminRequest(request("127.0.0.1", { host: "localhost:8080", origin: "http://localhost:8081" })), false);
});
