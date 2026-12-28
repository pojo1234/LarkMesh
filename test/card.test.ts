import assert from "node:assert/strict";
import test from "node:test";
import { buildFeishuCard, splitCardText } from "../packages/core/src/channels/feishu/cards.js";

test("builds Feishu Card 2.0 and neutralizes arbitrary links", () => {
  const card = buildFeishuCard({
    kind: "answer",
    text: "# 结论\n\n请访问 [未知站点](https://example.com)",
  }) as Record<string, unknown>;
  assert.equal(card.schema, "2.0");
  assert.equal(card.header, undefined);
  assert.match(JSON.stringify(card.body), /&#91;未知站点&#93;&#40;https:/);
});

test("welcome cards have a header and long answers are chunked", () => {
  const card = buildFeishuCard({ kind: "welcome", text: "欢迎" }, "业务助手") as Record<string, unknown>;
  assert.ok(card.header);
  assert.match(JSON.stringify(card.header), /业务助手/);
  assert.deepEqual(splitCardText("12345", 2), ["12", "34", "5"]);
});
