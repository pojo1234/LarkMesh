import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BotSettingsStore, applyBotSettings, describeBotSettings, parseBotSettings } from "../src/admin/bot-settings.js";
import { sameSettings } from "../src/storage.js";
import { loadConfig } from "../src/config.js";

test("机器人配置忽略字段顺序和缺失的可选值，凭据或开关变化才需重连", () => {
  const saved = { id: "bot", secret: "old" };
  assert.ok(sameSettings(saved, { secret: "old", identityHint: undefined, id: "bot" }));
  assert.ok(!sameSettings(saved, { ...saved, secret: "new" }));
  assert.ok(!sameSettings({ ...saved, cardsEnabled: true }, saved));
});

test("保存机器人配置并发写入不同渠道，文件可重新加载且仅当前用户可读写", async () => {
  const directory = await mkdtemp(join(tmpdir(), "larkmesh-bot-settings-"));
  try {
    const store = await BotSettingsStore.open(directory);
    await Promise.all([
      store.update("feishu", () => parseBotSettings("feishu", { id: "cli_1", secret: "secret-test" })),
      store.update("dingtalk", () => parseBotSettings("dingtalk", { id: "ding_1", secret: "ding-secret", cardsEnabled: true })),
    ]);
    assert.equal((await stat(join(directory, "channel-credentials.json"))).mode & 0o777, 0o600);
    const restored = await BotSettingsStore.open(directory);
    const config = loadConfig({ DATABASE_URL: "postgresql://localhost/test", FEISHU_ENABLED: "true" }, { validateChannelCredentials: false });
    applyBotSettings(config, "feishu", restored.get("feishu")!);
    applyBotSettings(config, "dingtalk", restored.get("dingtalk")!);
    assert.equal(config.feishu.appSecret, "secret-test");
    assert.deepEqual(describeBotSettings(config, "feishu", true), {
      id: "cli_1", identityHint: undefined, hasSecret: true, source: "console",
    });
    assert.equal(config.dingtalk.cardsEnabled, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("相同机器人可留空保留密钥，更换 ID 后必须重新提供密钥", () => {
  const original = { id: "old", secret: "old-secret" };
  assert.equal(parseBotSettings("wecom", { id: "old", secret: "" }, original).secret, "old-secret");
  assert.throws(() => parseBotSettings("wecom", { id: "new", secret: "" }, original), /重新输入密钥/);
  assert.equal(parseBotSettings("wecom", { id: "new", secret: "new-secret" }, original).secret, "new-secret");
});
