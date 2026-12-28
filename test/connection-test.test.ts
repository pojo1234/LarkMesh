import assert from "node:assert/strict";
import test from "node:test";
import { loadLegacyConfig } from "../scripts/legacy-config.js";
import { testBot, testSpeech } from "../packages/core/src/admin/connection-test.js";

test("飞书探测验证应用和机器人身份，不返回令牌", async () => {
  const config = loadLegacyConfig({ DATABASE_URL: "postgresql://localhost/test" });
  const request: typeof fetch = async url => String(url).endsWith("/bot/v3/info")
    ? Response.json({ code: 0, bot: { open_id: "bot" } })
    : Response.json({ code: 0, tenant_access_token: "private-token" });
  const bot = { id: "a", secret: "s" };
  const result = await testBot("feishu", bot, config, false, request);
  assert.match(result.message, /bot/);
  assert.doesNotMatch(result.message, /private-token/);
  await assert.rejects(testBot("feishu", { ...bot, identityHint: "other" }, config, false, request), /不符/);
});

test("转写探测使用静音 WAV，允许空文本并拒绝异常响应", async () => {
  const draft = { url: "https://example.test/audio/transcriptions", model: "whisper-1" };
  const result = await testSpeech(draft, async (_, init) => {
    const form = init?.body as FormData;
    assert.equal(form.get("model"), draft.model);
    assert.equal((form.get("file") as Blob).size, 32044);
    return Response.json({ text: "" });
  });
  assert.match(result.message, /有效响应/);
  await assert.rejects(testSpeech(draft, async () => Response.json({})), /text/);
});
