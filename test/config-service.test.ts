import assert from "node:assert/strict";
import test from "node:test";
import { postgresDatabase } from "../packages/database/src/postgres.js";
import { Pool } from "pg";
import { ConfigService } from "../packages/core/src/config-service.js";
import { ConfigConflict, loadEnvConfig } from "../packages/core/src/config.js";
import { describeBotSettings } from "../packages/core/src/admin/bot-settings.js";

test("配置在 PostgreSQL 中跨实例恢复，过期写入不覆盖新版本", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  // 独享单连接池，让本测试的所有读写都在同一回滚事务中执行。
  const env = loadEnvConfig({ DATABASE_URL: process.env.TEST_DATABASE_URL, DATABASE_SSL_MODE: "disable" });
  assert.equal(env.databaseDriver, "postgres");
  const pool = postgresDatabase(new Pool({ connectionString: env.databaseUrl, max: 1, idleTimeoutMillis: 0 }));
  try {
    await pool.query("BEGIN");
    const first = await ConfigService.load(pool, env);
    const stale = await ConfigService.load(pool, env);
    const revision = first.services.describeSections(first.config).assistant.revision;
    const assistant = { revision, name: "测试助手", instructions: "分行回答" };
    await first.services.save("assistant", assistant, first.config);
    await assert.rejects(stale.services.save("assistant", assistant, stale.config), ConfigConflict);
    const version = first.version("feishu");
    const bot = { id: "test-bot", secret: "test-secret", maxImageBytes: 2048 };
    await first.saveBot("feishu", bot, version);
    await assert.rejects(stale.saveBot("feishu", bot, version), ConfigConflict);
    const restored = await ConfigService.load(pool, env);
    assert.equal(restored.config.agentName, assistant.name);
    assert.equal(restored.services.assistantInstructions, assistant.instructions);
    assert.equal(restored.config.feishu.maxImageBytes, 2048);
    assert.equal(restored.config.feishu.appSecret, bot.secret);
    assert.equal(restored.version("feishu"), version + 1);
    assert.equal(restored.version("wecom"), first.version("wecom"));
    assert.equal(restored.snapshot().revision, stale.snapshot().revision + 1);
    assert.ok(!JSON.stringify(describeBotSettings(restored.config, "feishu", version + 1)).includes(bot.secret));
  } finally {
    try { await pool.query("ROLLBACK"); } finally { await pool.end(); }
  }
});
