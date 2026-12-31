import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, rm, symlink, readFile } from "node:fs/promises";
import { loadEnvConfig } from "../packages/core/src/config.js";
import { startRuntime } from "../packages/core/src/runtime.js";
import { WorkspaceBrowser } from "../packages/core/src/admin/files.js";
import { MemoryStore } from "../packages/core/src/memory/store.js";
import { webSource } from "../packages/core/src/admin/web-chat.js";
import { testServer, McpBridge } from "../packages/core/src/admin/mcp.js";

test("工作文件拒绝越界、链接、覆盖和只读上传", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dofinch-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "work");
  await mkdir(dir);
  await symlink(root, join(dir, "outside"), "junction");
  const files = new WorkspaceBrowser(dir, false);
  await files.upload("", "a.md", "YQ==");
  assert.equal((await files.download("a.md")).data, "YQ==");
  assert.equal((await files.list("", "a")).entries.length, 1);
  await assert.rejects(files.upload("", "a.md", "Yg=="));
  await assert.rejects(files.download("../a.md"));
  await assert.rejects(files.list("outside"));
  await assert.rejects(new WorkspaceBrowser(dir, true).upload("", "b.md", "YQ=="));
});

test("受限记忆按来源查重、编辑、检索和删除，不进入共享文件", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dofinch-mem-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, "shared.md");
  const memory = new MemoryStore(
    join(root, "public"),
    shared,
    false,
    new MemoryStore(join(root, "private"), join(root, "me.md")),
  );
  const a = webSource(randomUUID()),
    b = webSource(randomUUID());
  for (const visibility of ["shared", "user", "conversation"] as const) {
    await memory.remember({ kind: "durable", visibility, source: a, body: "日报 " + visibility });
  }
  assert.doesNotMatch(await readFile(shared, "utf8"), /conversation|日报 user/);
  assert.equal((await memory.search("日报")).length, 1);
  assert.equal((await memory.search("日报", 8, a)).length, 3);
  assert.equal((await memory.search("日报", 8, b)).length, 2);
  assert.equal((await memory.search("日报", 8, { ...b, senderOpenId: "other" })).length, 1);
  const id = (await memory.list()).find((d) => d.visibility === "conversation")!.id;
  await memory.change(id, "edit", "周报");
  await memory.change(id, "pin", "");
  assert.equal((await memory.search("", 8, a))[0]!.body, "周报");
  await memory.change(id, "delete", "");
  assert.equal((await memory.search("周报", 8, a)).length, 0);
});

test("MCP Stdio 默认关闭，逐次审批后调用并可取消", async () => {
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {method,id,params}=JSON.parse(line);
    if(id===undefined) return;
    const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"demo",version:"1"}}:
      method==="tools/list"?{tools:[{name:"echo",inputSchema:{type:"object"}}]}:{content:[{type:"text",text:"ok"}]};
    console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
  })`;
  const config = await testServer("demo", { command: process.execPath, args: ["-e", script] });
  const bridge = new McpBridge(() => [config]);
  const request = { scopeId: "test", source: webSource(randomUUID()), prompt: "test" };
  assert.equal(bridge.tools(request).length, 0);
  config.allowed = ["echo"];
  const tool = bridge.tools(request)[0]!;
  const blocked = tool.execute("1", {});
  bridge.answer(bridge.requests()[0]!.id, false);
  await assert.rejects(blocked);
  const accepted = tool.execute("2", {});
  bridge.answer(bridge.requests()[0]!.id, true);
  assert.match((await accepted).content[0]!.text, /ok/);
});

test("正式对话恢复 Pi 上下文、技能开关、用量和模型配置，调试模式保持独立", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dofinch-web-"));
  const old = process.env.DOFINCH_DEFAULT_WORKSPACE;
  process.env.DOFINCH_DEFAULT_WORKSPACE = join(root, "work");
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "demo" }] }));
    if (!JSON.parse(text).stream) return res.end(JSON.stringify({ choices: [] }));
    requests.push(text);
    if (JSON.parse(text).model === "offline") {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: "offline" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const schedule = JSON.stringify(JSON.parse(text).messages.at(-1)).includes("定时测试");
    const choices = schedule
      ? [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "scheduled_task",
                    arguments: JSON.stringify({
                      action: "create",
                      name: "提醒",
                      instruction: "返回提醒",
                      schedule: { kind: "after", delaySeconds: 1 },
                    }),
                  },
                },
              ],
            },
            finish_reason: null,
          },
          { delta: {}, finish_reason: "tool_calls" },
        ]
      : [
          { delta: { role: "assistant", content: "已收到" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" },
        ];
    for (const choice of choices) {
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            model: "demo",
            created: 1,
            choices: [{ index: 0, ...choice }],
            usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
          }) +
          "\n\n",
      );
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = { ...loadEnvConfig({ DATABASE_DRIVER: "pglite", DOFINCH_DATA_DIR: join(root, "data") }), port: 0 };
  let runtime = await startRuntime(config);
  t.after(async () => {
    if (old === undefined) delete process.env.DOFINCH_DEFAULT_WORKSPACE;
    else process.env.DOFINCH_DEFAULT_WORKSPACE = old;
    server.closeAllConnections();
    server.close();
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  async function post(route: string, body: object = {}) {
    const res = await fetch("http://127.0.0.1:" + runtime.port + "/admin/api/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, route === "studio/start" ? 202 : 200, text);
    return text;
  }
  const model = {
    provider: "demo",
    modelId: "demo",
    api: "openai-completions",
    thinkingLevel: "off",
    vision: false,
    baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "mock-private",
  };
  await post("studio/model", { ...model, action: "test" });
  assert.match(await post("studio/model", { ...model, action: "discover" }), /demo/);
  const profiles = await post("studio/model", { ...model, action: "enable" });
  assert.doesNotMatch(profiles, /mock-private/);
  const id = randomUUID();
  const skill = "---\nname: demo-sample\ndescription: Skill sample\n---\n演示指令";
  await post("studio/skill", { content: skill });
  assert.match(await post("studio/send", { id, prompt: "第一轮冒烟测试" }), /"done"/);
  assert.doesNotMatch(requests[0]!, /demo-sample/);
  assert.match(requests[0]!, /scheduled_task/);
  await post("studio/skill", { action: "toggle", name: "demo-sample", disabled: false });
  await runtime.stop();
  runtime = await startRuntime(config);
  assert.match(await post("studio/send", { id, prompt: "第二轮" }), /"tokens":11/);
  assert.match(requests[1]!, /第一轮冒烟测试/);
  assert.match(requests[1]!, /demo-sample/);
  const threads = JSON.parse(await post("studio/threads"));
  assert.equal(threads.threads[0].turns.length, 2);
  assert.equal(threads.profiles.length, 1);
  assert.equal(JSON.parse(await post("studio/home")).usage[0].tokens, 22);
  assert.match(await post("chat", { prompt: "调试", history: [] }), /"done"/);
  assert.doesNotMatch(requests[2]!, /第一轮冒烟测试|memory_write/);
  await post("studio/skill", { name: "demo-sample", content: skill + "2" });
  await post("studio/skill", { name: "demo-sample", rollback: true });
  assert.equal(JSON.parse(await post("studio/skills")).managed[0].content, skill);
  const response = await post("studio/send", { id, prompt: "定时测试" });
  assert.match(response, /"name":"scheduled_task"/);
  assert.match(response, /"failed":false/);
  const deadline = Date.now() + 8000;
  let latest;
  do {
    await new Promise((resolve) => setTimeout(resolve, 150));
    latest = JSON.parse(await post("studio/threads")).threads[0].turns.at(-1);
  } while (latest.question !== "定时任务" && Date.now() < deadline);
  assert.equal(latest.question, "定时任务");
  assert.match(latest.answer, /已收到/);
  await post("studio/model", { ...model, modelId: "offline", action: "enable" });
  await post("studio/model", { action: "fallback", id: threads.profiles[0].id });
  assert.match(await post("studio/send", { id, prompt: "检查备用模型" }), /"done"/);
  assert.equal(JSON.parse(requests.at(-2)!).model, "offline");
  assert.equal(JSON.parse(requests.at(-1)!).model, "demo");
  const receipt = JSON.parse(await post("studio/start", { id, prompt: "在后台执行" }));
  assert.ok(receipt.runId);
  const limit = Date.now() + 6000;
  let summary;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    summary = JSON.parse(await post("studio/notifications", { brief: true }));
  } while (summary.running.length && Date.now() < limit);
  assert.equal(summary.running.length, 0);
  const progress = JSON.parse(await post("studio/progress", { id, count: 0 }));
  assert.equal(progress.turns.at(-1).runId, receipt.runId);
  assert.equal(progress.turns.at(-1).state, "完成");
  const found = JSON.parse(await post("studio/sessions", { query: "在后台执行", channel: "web" }));
  assert.equal(found.items[0].id, id);
  const details = JSON.parse(await post("studio/sessions", { id }));
  assert.ok(details.items.some((m: { role: string }) => m.role === "定时任务"));
  const feed = JSON.parse(await post("studio/notifications"));
  assert.ok(feed.items.some((n: { kind: string; jobId: string }) => n.kind === "scheduled" && n.jobId));
  assert.ok(feed.unread >= 2);
  assert.equal(JSON.parse(await post("studio/notifications", { action: "readAll" })).unread, 0);
  await post("studio/thread", { action: "delete", id });
  assert.equal(JSON.parse(await post("studio/threads")).threads.length, 0);
});

test("Streamable HTTP 客户端发送认证头并列出远端工具", async (t) => {
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer example") {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    const { method, params, id } = JSON.parse(text);
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "http", version: "1" },
          }
        : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = await testServer("test", {
    url: "http://127.0.0.1:" + address.port + "/mcp",
    headers: { authorization: "Bearer example" },
  });
  assert.equal(config.tools[0]?.name, "echo");
  assert.equal(config.ask, true);
  assert.deepEqual(config.allowed, []);
});
