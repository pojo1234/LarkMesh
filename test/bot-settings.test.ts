import { loadLegacyConfig as loadConfig } from "../scripts/legacy-config.js";
import assert from "node:assert/strict";
import test from "node:test";
import { applyBotSettings, describeBotSettings, parseBotSettings } from "../packages/core/src/admin/bot-settings.js";
import { sameSettings } from "../packages/core/src/storage.js";


test("机器人配置忽略字段顺序和缺失的可选值，凭据或开关变化才需重连", () => {
  const saved = { id: "bot", secret: "old" };
  assert.ok(sameSettings(saved, { secret: "old", identityHint: undefined, id: "bot" }));
  assert.ok(!sameSettings(saved, { ...saved, secret: "new" }));
  assert.ok(!sameSettings({ ...saved, cardsEnabled: true }, saved));
});

test("飞书图片大小校验与密钥脱敏", () => {
  const config = loadConfig({ DATABASE_URL: "postgresql://localhost/test" });
  const input = { id: "cli_1", secret: "secret-test", maxImageBytes: 1024 };
  applyBotSettings(config, "feishu", parseBotSettings("feishu", input));
  assert.deepEqual(describeBotSettings(config, "feishu", 2), {
    id: "cli_1", identityHint: undefined, hasSecret: true, revision: 2, maxImageBytes: 1024,
  });
  assert.throws(() => parseBotSettings("feishu", { ...input, maxImageBytes: 0 }));
});

test("相同机器人可留空保留密钥，更换 ID 后必须重新提供密钥", () => {
  const original = { id: "old", secret: "old-secret" };
  assert.equal(parseBotSettings("wecom", { id: "old", secret: "" }, original).secret, "old-secret");
  assert.throws(() => parseBotSettings("wecom", { id: "new", secret: "" }, original), /重新输入密钥/);
  assert.equal(parseBotSettings("wecom", { id: "new", secret: "new-secret" }, original).secret, "new-secret");
});
