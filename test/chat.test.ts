import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseChat, streamChat } from "../packages/core/src/admin/chat.js";
import { previewTool, type ChatEvent } from "../packages/core/src/agent/debug.js";
import { PiAgent } from "../packages/core/src/agent/pi.js";
import { MemoryStore } from "../packages/core/src/memory/store.js";
import { initDataPaths } from "../packages/core/src/storage.js";
import { conversationStore } from "./support/stores.js";

test("调试拒绝路径、角色、空消息、非法文件和过长历史", () => {
  const valid = { prompt: "问题", history: [] };
  for (const extra of [{ prompt: " " }, { sessionFile: "/tmp/test" }, { role: "system" },
    { history: Array(11).fill({ question: "q", answer: "a" }) }, { file: { name: "a", data: "!!!" } },
    { file: { name: "a", data: Buffer.alloc(64001, 65).toString("base64") } }]) {
    assert.throws(() => parseChat({ ...valid, ...extra }));
  }
  assert.equal(parseChat({ ...valid, file: { name: "a", data: "YWJj" } }).file?.data.toString(), "abc");
});

test("预览复用 Cron 时区规则，不创建任务", async () => {
  const result = await previewTool.execute("test", { schedule: { kind: "cron", expression: "0 18 * * 1-5", timezone: "Asia/Shanghai" } });
  assert.equal(result.details.preview.length, 3);
  for (const at of result.details.preview) assert.equal(new Date(at).getUTCHours(), 10);
});

test("调试流屏蔽上游异常，浏览器断开会中止运行", async t => {
  let stopped!: () => void;
  const cancelled = new Promise<void>(resolve => { stopped = resolve; });
  const server = createServer((req, res) => {
    void streamChat(res, { prompt: "问题", history: [] }, async (_, signal, send) => {
      send({ type: "delta", text: "你好" });
      if (req.url === "/fail") throw new Error("PRIVATE");
      await once(signal, "abort");
      stopped();
    }, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const text = await (await fetch(origin + "/fail")).text();
  assert.match(text, /你好/);
  assert.match(text, /"error"/);
  assert.doesNotMatch(text, /PRIVATE/);
  const controller = new AbortController();
  await fetch(origin, { signal: controller.signal });
  controller.abort();
  await Promise.race([cancelled, new Promise((_, reject) => setTimeout(reject, 2000).unref())]);
});

test("真实 Pi 会话向本地模拟模型发送 Skill、历史和附件，只声明两个调试工具", async t => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-chat-"));
  const paths = await initDataPaths(root);
  const skills = join(root, "skills");
  await mkdir(join(skills, "sample"), { recursive: true });
  await writeFile(join(skills, "sample", "SKILL.md"), "---\nname: sample\ndescription: 测试\n---\n调试指令样本");
  let payload = "";
  const server = createServer(async (req, res) => {
    for await (const chunk of req) payload += chunk.toString();
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ delta: { role: "assistant", content: "你好" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" }]) {
      res.write("data: " + JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "test",
        created: 1, choices: [{ index: 0, ...choice }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = new PiAgent({
    enabled: true, provider: "test", modelId: "test", baseUrl: `http://127.0.0.1:${address.port}`,
    api: "openai-completions", apiKey: "test", thinkingLevel: "off", vision: false,
  }, paths, skills, conversationStore(), () => assert.fail("不应装配渠道工具"), "测试助手");
  const events: ChatEvent[] = [];
  await agent.debugChat({ prompt: "/skill:sample 测试", history: [{ question: "早上", answer: "历史回复" }],
    file: { name: "a.txt", mime: "text/plain", data: Buffer.from("附件样本") } },
    AbortSignal.timeout(10000), event => events.push(event), new MemoryStore(paths.memory, paths.longTermMemory));
  for (const expected of ["调试指令样本", "历史回复", "附件样本"]) assert.ok(payload.includes(expected), expected);
  assert.deepEqual(JSON.parse(payload).tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    ["memory_search", "schedule_preview"]);
  assert.ok(events.some(event => event.type === "delta" && event.text === "你好"));
  assert.equal(events.at(-1)?.type, "done");
});
