import assert from "node:assert/strict";
import test from "node:test";
import { createFeishuTools } from "../packages/core/src/channels/feishu/tools/index.js";
import type { FeishuGateway } from "../packages/core/src/channels/feishu/client.js";

const execute = async (service: ReturnType<typeof createFeishuTools>, params: unknown) => {
  const tool = service.find((item) => item.name === "feishu_im");
  assert.ok(tool);
  return (tool.execute as any)("call-1", params);
};

test("uses only the injected bot gateway to resolve and send Feishu messages", async () => {
  const sends: unknown[] = [];
  const service = createFeishuTools({
    async requestBot() { throw new Error("unused"); },
    async uploadBotFile() { throw new Error("unused"); },
    async downloadBotFile() { throw new Error("unused"); },
    async searchUsers(query) {
      assert.equal(query, "阿顿");
      return { users: [{ openId: "ou_target", name: "阿顿" }], totalMatches: 1, scannedUsers: 1, complete: true, truncated: false, warnings: [] };
    },
    async sendTo(receiveIdType, receiveId, message) {
      sends.push({ receiveIdType, receiveId, message });
      return { messageId: "om_sent", messageIds: ["om_sent"] };
    },
  }, process.cwd(), true);

  const found = await execute(service, { action: "search_user", query: "阿顿" });
  assert.equal(found.details.users[0].openId, "ou_target");
  const sent = await execute(service, {
    action: "send_message",
    receiveIdType: "open_id",
    receiveId: "ou_target",
    text: "测试消息",
  });
  assert.equal(sent.details.messageId, "om_sent");
  assert.deepEqual(sends, [{
    receiveIdType: "open_id",
    receiveId: "ou_target",
    message: { kind: "answer", text: "测试消息" },
  }]);
});

test("reply messages include thread routing and a stable per-call idempotency key", async () => {
  const calls: unknown[][] = [];
  const gateway = {
    async requestBot(...args: unknown[]) { calls.push(args); return { message_id: "om_reply" }; },
  } as unknown as FeishuGateway;
  const service = createFeishuTools(gateway, process.cwd(), true);
  assert.deepEqual(service.map((tool) => tool.name), ["feishu_im", "feishu_content", "feishu_base", "feishu_sheets"]);
  const params = { action: "reply_message", messageId: "om_source", text: "回复内容", inThread: true };
  await execute(service, params);
  await execute(service, params);
  assert.deepEqual(calls[0], calls[1]);
  const body = calls[0]?.[3] as Record<string, unknown>;
  assert.equal(body.reply_in_thread, true);
  assert.equal(JSON.parse(body.content as string).text, "回复内容");
  assert.match(body.uuid as string, /^[a-f0-9]{32}$/);
});

test("bot send failures propagate instead of returning a successful delivery", async () => {
  const service = createFeishuTools({
    async sendTo() { throw new Error("Bot has NO availability to this user"); },
  } as unknown as FeishuGateway, process.cwd(), true);
  await assert.rejects(execute(service, {
    action: "send_message", receiveIdType: "open_id", receiveId: "ou_target", text: "测试",
  }), /NO availability/);
});

test("incomplete name searches do not claim that the user is invisible or absent", async () => {
  const service = createFeishuTools({
    async searchUsers() {
      return { users: [], totalMatches: 0, scannedUsers: 1, complete: false, truncated: false, warnings: ["部门读取失败"] };
    },
  } as unknown as FeishuGateway, process.cwd(), true);
  const result = await execute(service, { action: "search_user", query: "陆云杰" });
  assert.equal(result.details.complete, false);
  assert.match(result.content[0].text, /未完整覆盖/);
  assert.doesNotMatch(result.content[0].text, /机器人可见范围内没有匹配用户/);
});

test("飞书定时回合保留查询能力，禁止通过消息工具二次投递", async () => {
  const calls: string[] = [];
  const tools = createFeishuTools({
    async requestBot(method: string) { calls.push(method); return {}; },
  } as unknown as FeishuGateway, process.cwd(), false);
  const schema = JSON.stringify(tools.find((tool) => tool.name === "feishu_im")?.parameters);
  assert.match(schema, /search_chats/);
  await execute(tools, { action: "search_chats", query: "测试" });
  for (const action of ["send_message", "reply_message", "send_file"]) {
    assert.ok(!schema.includes(action));
    await assert.rejects(execute(tools, { action }), /禁止主动发送/);
  }
  assert.deepEqual(calls, ["GET"]);
});
