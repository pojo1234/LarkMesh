import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTurnRequest } from "../src/agent/runtime.js";
import { SelectionRequests, type SelectionCard } from "../src/interaction/selection.js";
import { createSelectionTool } from "../src/tools/selection.js";

const request: AgentTurnRequest = {
  scopeId: "scope",
  prompt: "选择项目",
  source: {
    platform: "feishu", scope: "dm:chat", chatId: "chat", chatType: "p2p",
    messageId: "message", senderOpenId: "owner",
  },
};
const options = [{ label: "项目 A", value: "a" }, { label: "项目 B", value: "b" }];

test("the tool waits for the initiating user and returns the stored option only once", async () => {
  const selections = new SelectionRequests();
  let card: SelectionCard | undefined;
  const tool = createSelectionTool(selections, () => request, async (_source, sent) => { card = sent; });
  let resolved = false;
  const result = tool.execute("tool", { question: "选择项目", options }).then((value) => {
    resolved = true;
    return value;
  });
  await Promise.resolve();
  assert.ok(card);
  assert.equal(resolved, false);
  const token = card.options[1]!.token;
  assert.equal(selections.select({ platform: "wecom", userId: "owner", token }), "unavailable");
  assert.equal(selections.select({ platform: "feishu", userId: "other", token }), "forbidden");
  assert.equal(selections.select({ platform: "feishu", userId: "owner", token }), "selected");
  assert.equal(selections.select({ platform: "feishu", userId: "owner", token }), "unavailable");
  assert.deepEqual((await result).details, { status: "selected", selection: options[1] });
});

test("expiry, cancellation and delivery errors release the pending selection", async () => {
  const selections = new SelectionRequests();
  let token = "";
  const publish = async (card: SelectionCard) => { token = card.options[0]!.token; };
  const expired = await selections.request(request.source, "选择项目", options, 10, publish);
  assert.deepEqual(expired, { status: "expired" });
  assert.equal(selections.select({ platform: "feishu", userId: "owner", token }), "unavailable");

  const controller = new AbortController();
  const pending = selections.request(request.source, "选择项目", options, 1000, publish, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: "cancelled" });
  await assert.rejects(selections.request(request.source, "选择项目", options, 1000, async () => {
    throw new Error("平台不可用");
  }), /平台不可用/);
  assert.equal(selections.isWaiting("feishu", request.source.scope), false);

  token = "";
  const waiting = selections.request(request.source, "选择项目", options, 1000, publish);
  selections.close();
  assert.deepEqual(await waiting, { status: "cancelled" });
  assert.deepEqual(await selections.request(request.source, "选择项目", options, 1000, publish), { status: "cancelled" });
  assert.equal(token, "");
});
