/** 升级已有 004 部署。默认预览，显式 --apply 才提交。 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadEnvConfig, type Config } from "../packages/core/src/config.js";
import { createDatabase } from "../packages/database/src/postgres.js";
import { readText } from "../packages/core/src/storage.js";
import { channels } from "../packages/core/src/channels/channel.js";
import { defaultPolicy, validatePolicy } from "../packages/core/src/admin/policy.js";
import { applyBotSettings, parseBotSettings, settingsFor } from "../packages/core/src/admin/bot-settings.js";
import { fromConfig, parseGroup, serviceSections, validateWorkspace } from "../packages/core/src/admin/service-settings.js";
import { splitBotSettings } from "../packages/core/src/config-service.js";
import { loadLegacyConfig } from "./legacy-config.js";

const env = loadEnvConfig(process.env);
async function legacyFile(name: string) {
  const text = await readText(join(env.dataDir, name));
  if (text === undefined) return {};
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* 不把包含密钥的 JSON 片段写入日志 */ }
  throw new Error(`${name} 格式错误`);
}

const apply = process.argv.includes("--apply");
if (env.databaseDriver !== "postgres") throw new Error("旧版配置迁移仅适用于 PostgreSQL");
const pool = createDatabase(env.databaseUrl, env.databaseSslMode);
async function migrate() {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query(apply ? "BEGIN" : "BEGIN READ ONLY");
    await client.query("SELECT pg_advisory_xact_lock(1279349579)");
    const { rows: [tables] } = await client.query(`SELECT to_regclass('larkmesh.admin_policy') AS policy,
      to_regclass('larkmesh.service_config') AS services, to_regclass('larkmesh.channel_config') AS channels`);
    if (tables.services || tables.channels) {
      if (!tables.services || !tables.channels) throw new Error("配置表不完整，请核对迁移状态");
      console.info("配置表已存在，跳过导入，不覆盖现有数据");
      return;
    }
    if (!tables.policy) throw new Error("旧库请先应用 004，空库请执行 db:init");
    if (apply) await client.query("LOCK TABLE larkmesh.admin_policy IN SHARE MODE");
    const { rows: [old] } = await client.query("SELECT settings FROM larkmesh.admin_policy WHERE id=1");
    const policy = old ? validatePolicy(old.settings) : defaultPolicy();
    const saved = await legacyFile("service-settings.json");
    const bots = await legacyFile("channel-credentials.json");
    const config = loadLegacyConfig(process.env, {
      validateChannelCredentials: false, validateWorkspace: saved.workspace === undefined,
      savedModel: saved.model === undefined ? undefined : parseGroup("model", saved.model, undefined) as Config["pi"],
    });
    const groups = fromConfig(config);
    const sql = await readFile(new URL("../packages/database/migrations/005_create_config.sql", import.meta.url), "utf8");
    if (apply) await client.query(sql.replace(/^BEGIN;\s*/i, "").replace(/COMMIT;\s*$/i, ""));
    for (const section of serviceSections) {
      // 旧后台按整组覆盖，只有原本不在助手文件中的名称需要从环境变量继承。
      const input = saved[section] === undefined ? groups[section] : saved[section];
      const value = parseGroup(section, input, section === "assistant" ? groups.assistant : undefined);
      if (section === "workspace") await validateWorkspace(value as typeof groups.workspace);
      if (apply) await client.query("UPDATE larkmesh.service_config SET config=$2 WHERE section=$1", [section, value]);
      console.info(section, saved[section] === undefined ? "环境变量或默认值" : "后台文件");
    }
    for (const channel of channels) {
      if (bots[channel] !== undefined) {
        const bot = parseBotSettings(channel, bots[channel] as Record<string, unknown>);
        if (channel === "feishu") bot.maxImageBytes = config.feishu.maxImageBytes;
        applyBotSettings(config, channel, bot);
      }
      const { enabled = config[channel].enabled, ...access } = policy[channel];
      const input = settingsFor(config, channel);
      const { credentials, options } = splitBotSettings(parseBotSettings(channel, { ...input }, undefined, true));
      const active = Boolean(enabled && credentials.id && credentials.secret);
      if (apply) await client.query(`UPDATE larkmesh.channel_config SET enabled=$2, credentials=$3, options=$4,
        access_policy=$5 WHERE channel=$1`, [channel, active, credentials, options, access]);
      console.info(channel, bots[channel] === undefined ? "环境变量或默认值" : "后台文件", active ? "启用" : "关闭", access.mode);
    }
    if (apply) { await client.query("COMMIT"); committed = true; }
    console.info(apply ? "配置导入完成，旧表和旧文件保持不变" : "只读预览完成，未写入数据库");
  } finally {
    try { if (!committed) await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
}

try { await migrate(); }
catch (error) {
  const failure = error as Error & { code?: string };
  console.error("迁移失败", failure.code ?? (failure.message.includes("timeout") ? "数据库连接超时" : failure.message));
  process.exitCode = 1;
} finally { await pool.end(); }
