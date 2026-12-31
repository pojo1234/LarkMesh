import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Notifications } from "../packages/core/src/admin/notifications.js";
import { SessionCenter } from "../packages/core/src/admin/session-center.js";
import { WebChat } from "../packages/core/src/admin/web-chat.js";
import type { ConversationRepository } from "../packages/core/src/conversation/repository.js";
import { stableId, WriteQueue } from "../packages/core/src/storage.js";

const input = { prompt: "统计日报", history: [] };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dofinch-center-"));
  const messages = join(root, "web");
  const file = join(root, "notifications.json");
  const desktop: string[][] = [];
  const notices = new Notifications(file, (id, title) => desktop.push([id, title]));
  const store: ConversationRepository = {
    sessions: new WriteQueue(),
    ensureBinding: async (scope) => ({
      scope,
      sessionId: "pending",
      generation: 0,
      updatedAt: new Date().toISOString(),
    }),
    resetBinding: async () => assert.fail("不应重置会话"),
    writeBinding: async () => {},
    readChatMode: async () => undefined,
    writeChatMode: async () => {},
  };
  const openChat = () => new WebChat(messages, store, () => {}, notices);
  const chat = openChat();
  await chat.load();
  t.after(async () => {
    await chat.stop();
    await notices.flush();
    await rm(root, { recursive: true, force: true });
  });

  const sessions = join(root, "sessions");
  const bindings: { scope: string; session_id: string; session_file: string; updated_at: Date }[] = [];
  const center = new SessionCenter(
    {
      async query<T extends object>() {
        return { rows: bindings as T[], rowCount: bindings.length };
      },
    },
    sessions,
    chat,
  );
  function bind(scope: string, session_file = join(sessions, stableId(scope), "history.jsonl")) {
    bindings.push({ scope, session_id: "current", session_file, updated_at: new Date() });
    return session_file;
  }
  return { root, messages, file, desktop, notices, chat, openChat, center, bind };
}

test("Web Chat 客户端断开只取消订阅，后台仍完成并保留工具记录", async (t) => {
  const { chat, openChat, notices, messages } = await fixture(t);
  const id = await chat.create("日报");
  const client = new AbortController();
  const events: string[] = [];
  const run = chat.runner(
    id,
    {
      async run({ signal, source, onEvent }) {
        const persisted = JSON.parse(await readFile(join(messages, id + ".json"), "utf8"));
        assert.equal(persisted.turns[0].runId, source.messageId);
        assert.equal(persisted.turns[0].state, "生成中");
        onEvent!({ type: "tool", name: "read", id: "one" });
        assert.equal(chat.active()[0]?.tool, "read");
        client.abort();
        assert.equal(signal?.aborted, false);
        onEvent!({ type: "tool", name: "read", id: "one", failed: false });
        onEvent!({ type: "delta", text: "继续" });
        const progress = chat.progress(id, 0, 0);
        assert.ok(progress.turns);
        assert.equal(progress.turns[0]?.answer, "继续");
        return { text: "继续完成", tokens: 42 };
      },
    },
  );
  await run(input, client.signal, (event) => events.push(event.type));
  assert.deepEqual(events, ["tool"]);
  assert.equal(chat.isRunning(id), false);
  const reopened = openChat();
  await reopened.load();
  const thread = reopened.list()[0]!;
  const turn = thread.turns[0]!;
  assert.equal(turn.state, "完成");
  assert.equal(turn.answer, "继续完成");
  assert.equal(turn.tokens, 42);
  assert.equal(turn.tools.length, 1);
  assert.equal(turn.tools[0]?.failed, false);
  assert.deepEqual(reopened.progress(id, 1, thread.updated), { unchanged: true });
  assert.equal(notices.list()[0]?.state, "completed");
  assert.equal(notices.list()[0]?.threadId, id);
});

test("同一会话拒绝重复启动，旧 runId、空 runId 不能取消新的一轮", async (t) => {
  const { chat, notices } = await fixture(t);
  const id = await chat.create("运行中");
  const agent = { run: async () => ({ text: "ok" }) };
  const previous = chat.launch(id, agent, input);
  await previous.finished;
  let markRunning!: () => void;
  const running = new Promise<void>((resolve) => {
    markRunning = resolve;
  });
  const current = chat.launch(
    id,
    {
      async run({ signal }) {
        assert.ok(signal);
        signal.throwIfAborted();
        markRunning();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        signal.throwIfAborted();
        return { text: "不应发送" };
      },
    },
    input,
  );
  assert.throws(() => chat.launch(id, agent, input), /正在生成/);
  await current.accepted;
  await Promise.race([running, current.finished]);
  assert.throws(() => chat.change(id, "delete", ""), /停止/);
  assert.throws(() => chat.cancel(id, previous.runId!), /已结束/);
  assert.throws(() => chat.cancel(id, ""), /已结束/);
  assert.equal(chat.active()[0]?.stopping, false);
  chat.cancel(id, current.runId!);
  assert.equal(chat.active()[0]?.stopping, true);
  await assert.rejects(current.finished, { name: "AbortError" });
  assert.equal(chat.list()[0]?.turns.at(-1)?.state, "已停止");
  assert.equal(notices.list()[0]?.state, "stopped");
  assert.throws(() => chat.cancel(id, current.runId!), /已结束/);
});

test("异常重启将进行中、停止中的任务标记为中断，不重放或重复提醒", async (t) => {
  const { messages, openChat, notices } = await fixture(t);
  for (const state of ["生成中", "停止中"]) {
    const id = randomUUID();
    const turn = { runId: randomUUID(), state, question: "发送消息", answer: "已发送", tokens: 0, ms: 0, tools: [] };
    await writeFile(join(messages, id + ".json"), JSON.stringify({ id, updated: 1, turns: [turn] }));
  }
  for (let i = 0; i < 2; i++) {
    const chat = openChat();
    await chat.load();
    assert.deepEqual(chat.active(), []);
    assert.equal(chat.list().length, 2);
    for (const thread of chat.list()) {
      assert.equal(thread.turns.length, 1);
      assert.equal(thread.turns[0]?.state, "已中断");
      assert.equal(thread.turns[0]?.answer, "已发送");
      assert.match(thread.turns[0]?.error ?? "", /核对/);
    }
    assert.deepEqual(
      notices.list().map((n) => n.state),
      ["failed", "failed"],
    );
  }
});

test("通知默认静默，已读和桌面开关持久化，不传递上游异常、用户输入和审批内容", async (t) => {
  const { notices, chat, file, desktop } = await fixture(t);
  notices.approval("request", "文件访问");
  assert.equal(desktop.length, 0);
  await notices.update({ action: "desktop", enabled: true });
  const id = await chat.create("private-title");
  const failed = chat.launch(
    id,
    {
      async run() {
        throw new Error("private-upstream-key");
      },
    },
    { prompt: "private-prompt", history: [] },
  );
  await failed.accepted;
  await assert.rejects(failed.finished, /private-upstream-key/);
  await notices.flush();
  const [error, approval] = notices.list();
  assert.equal(error?.state, "failed");
  assert.equal(approval?.requestId, "request");
  assert.deepEqual(desktop, [[error?.id, error?.title]]);
  assert.doesNotMatch(await readFile(file, "utf8"), /private-/);
  assert.doesNotMatch(chat.list()[0]?.turns[0]?.error ?? "", /private-/);
  assert.equal(notices.snapshot().unread, 2);
  await notices.update({ action: "read", id: error!.id });
  const restored = new Notifications(file);
  await restored.load();
  assert.equal(restored.snapshot().desktop, true);
  assert.equal(restored.snapshot().available, false);
  assert.equal(restored.snapshot().unread, 1);
  assert.deepEqual(
    restored.list().map((n) => n.read),
    [true, false],
  );
  await restored.update({ action: "readAll" });
  await notices.load();
  assert.equal(notices.snapshot().unread, 0);
});

const message = (role: string, content: unknown) =>
  JSON.stringify({
    type: "message",
    message: { role, content, usage: { totalTokens: 19 } },
  });
async function history(path: string, lines: string[], id = "current") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, [JSON.stringify({ type: "session", id }), ...lines].join("\n"));
}

test("会话中心跨渠道检索文本和工具，仅显示用户与助手公开内容", async (t) => {
  const { center, bind, chat } = await fixture(t);
  const webId = await chat.create("日报 token=private-web");
  await chat.deliver(webId, "日报 API_KEY=private-web-key");
  await history(bind("dm:feishu"), [
    message("system", "private-system"),
    message(
      "user",
      "<shared_memory>private-memory</shared_memory>\n\n用户消息：飞书日报 密码：private-pwd\n聊天附件（private-file）",
    ),
    "损坏的单行",
    message("assistant", [
      { type: "text", text: "已完成 Bearer private-bearer" },
      { type: "thinking", thinking: "private-thinking" },
      { type: "toolCall", name: "ReadFile", arguments: { path: "private-path" } },
    ]),
    message("toolResult", "private-result"),
  ]);
  await history(bind("wecom:bot:group:team"), [message("user", "企微日报")]);
  await history(bind("dingtalk:bot:dm:person"), [message("user", "钉钉日报")]);
  const all = await center.request({ query: "日报" });
  assert.equal(all.total, 4);
  assert.doesNotMatch(JSON.stringify(all), /private-/);
  for (const channel of ["web", "feishu", "wecom", "dingtalk"]) {
    const result = await center.request({ channel, query: "日报" });
    assert.ok(!("summary" in result));
    assert.equal(result.total, 1);
    assert.equal(result.items[0]?.channel, channel);
  }
  const found = await center.request({ query: "readfile" });
  assert.ok(!("summary" in found));
  assert.equal(found.total, 1);
  const detail = await center.request({ id: found.items[0]?.id });
  assert.ok("summary" in detail);
  assert.equal(detail.summary.truncated, true);
  assert.equal(detail.summary.tokens, 19);
  assert.equal(detail.summary.tools, 1);
  assert.deepEqual(
    detail.items.map((item) => item.role),
    ["用户", "助手"],
  );
  assert.match(detail.items[0]!.text, /飞书日报/);
  assert.doesNotMatch(JSON.stringify(detail), /private-/);
  assert.equal((await center.request({ query: "private-" })).total, 0);
});

test("会话中心拒绝跨目录路径、目录链接和标识不符的日志", async (t) => {
  const { center, root, bind } = await fixture(t);
  const outside = join(root, "other", "history.jsonl");
  const lines = [message("user", "private-outside")];
  await history(bind("dm:outside", outside), lines);
  await history(bind("dm:stale"), lines, "old");
  await symlink(dirname(outside), dirname(bind("dm:link")), "junction");
  const list = await center.request({});
  assert.ok(!("summary" in list));
  assert.equal(list.total, 3);
  for (const item of list.items) {
    assert.equal(item.unavailable, true);
    const detail = await center.request({ id: item.id });
    assert.deepEqual(detail.items, []);
    assert.doesNotMatch(JSON.stringify(detail), /private-outside|history\.jsonl/);
  }
  await assert.rejects(center.request({ id: outside }), /不可用/);
});

test("历史引用包含“用户消息”标记时不泄露引用，JSON 格式的密钥也被遮蔽", async (t) => {
  const { center, bind } = await fixture(t);
  await history(bind("dm:context"), [
    message("user", "<quoted_message>用户消息：private-quote</quoted_message>\n\n用户消息：本人消息"),
    message("assistant", '{"token":"private-token"}'),
  ]);
  const detail = await center.request({ id: stableId("dm:context") });
  assert.ok("summary" in detail);
  assert.equal(detail.items[0]?.text, "本人消息");
  assert.doesNotMatch(JSON.stringify(detail), /private-/);
});

test("会话中心忽略技能正文和上下文，保留定时投递结果", async (t) => {
  const { center, bind } = await fixture(t);
  await history(bind("dm:skill"), [
    message(
      "user",
      '<skill name="sample">\n\n用户消息：private-body</skill>\n\n整理待办\n\n<shared_memory>private-content\n\n用户消息：private-internal</shared_memory>',
    ),
    JSON.stringify({
      type: "custom_message",
      customType: "scheduled_result",
      content: '<scheduled_result job_id="private-id">\n周报已生成\n</scheduled_result>',
    }),
    JSON.stringify({ type: "custom_message", customType: "other", content: "private-other" }),
    message("assistant", [{ type: "toolCall", name: { text: "private-object" } }]),
  ]);
  const detail = await center.request({ id: stableId("dm:skill") });
  assert.ok("summary" in detail);
  assert.equal(detail.items[0]?.text, "整理待办");
  assert.equal(detail.items[1]?.role, "定时任务");
  assert.equal(detail.items[1]?.text, "周报已生成");
  assert.doesNotMatch(JSON.stringify(detail), /private-/);
  assert.equal((await center.request({ query: "工具" })).total, 1);
});
