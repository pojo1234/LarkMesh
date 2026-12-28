import type { Database } from "../../database/src/types.js";
import { isDeepStrictEqual } from "node:util";
import { channels, type ChannelPlatform } from "./channels/channel.js";
import { ConfigConflict, type EnvConfig, type Config } from "./config.js";
import { applyBotSettings, parseBotSettings, type BotSettings } from "./admin/bot-settings.js";
import { parseGroup, serviceSections, ServiceSettingsStore, type GroupSettings, type ServiceSection } from "./admin/service-settings.js";
import { validatePolicy, type Policy } from "./admin/policy.js";
import { WriteQueue } from "./storage.js";

/** 渠道专属选项与凭据分别存储，沿用后台统一的凭据字段。 */
export function splitBotSettings({ maxImageBytes, cardsEnabled, ...credentials }: BotSettings) {
  return { credentials, options: { maxImageBytes, cardsEnabled } };
}

export class ConfigService {
  private readonly writes = new WriteQueue();

  private constructor(
    private readonly db: Database,
    readonly services: ServiceSettingsStore,
    readonly config: Config,
    private policy: Policy,
    private readonly versions: Record<ChannelPlatform, number>,
  ) {}

  /** 启动时校验所有分组。缺表时提示升级，禁止回退旧文件或开放访问。 */
  static async load(db: Database, base: EnvConfig) {
    const check = await db.query(`SELECT to_regclass('larkmesh.service_config') AS services,
      to_regclass('larkmesh.channel_config') AS channels`);
    if (!check.rows[0]?.services || !check.rows[0].channels) {
      throw new Error("缺少配置表，请按 packages/database/migrations/README.md 执行 db:migrate-config 升级");
    }
    const groups = {} as GroupSettings;
    const revisions = {} as Record<ServiceSection, number>;
    const { rows } = await db.query<{ section: string; config: unknown; revision: number }>("SELECT section, config, revision FROM larkmesh.service_config");
    for (const section of serviceSections) {
      const row = rows.find(r => r.section === section);
      if (!row) throw new Error(`缺少服务配置 ${section}`);
      Object.assign(groups, { [section]: parseGroup(section, row.config, undefined) });
      revisions[section] = row.revision;
    }
    const services = new ServiceSettingsStore(groups, revisions, async (section, value, revision) => {
      const result = await db.query(
        `UPDATE larkmesh.service_config SET config=$2, revision=revision+1, updated_at=now()
         WHERE section=$1 AND revision=$3`, [section, value, revision]);
      if (!result.rowCount) throw new ConfigConflict();
    });
    const config = services.load(base);
    const versions = {} as Record<ChannelPlatform, number>;
    const entries = {} as Policy;
    const bots = await db.query<{
      channel: ChannelPlatform; enabled: boolean; credentials: Record<string, unknown>;
      options: Record<string, unknown>; access_policy: Policy[ChannelPlatform]; revision: number;
    }>("SELECT channel, enabled, credentials, options, access_policy, revision FROM larkmesh.channel_config");
    for (const channel of channels) {
      const row = bots.rows.find(r => r.channel === channel);
      if (!row) throw new Error(`缺少渠道配置 ${channel}`);
      versions[channel] = row.revision;
      entries[channel] = { ...row.access_policy, enabled: row.enabled };
      const input = { ...row.credentials, ...row.options };
      // 允许未配置的渠道保持关闭，仍校验专属选项。
      const parsed = parseBotSettings(channel, input, undefined, true);
      applyBotSettings(config, channel, parsed);
      config[channel].enabled = row.enabled;
    }
    return new ConfigService(db, services, config, validatePolicy(entries), versions);
  }

  version(channel: ChannelPlatform) { return this.versions[channel]; }

  /** 页面一次提交整份策略，三个单调递增的行版本之和即页面版本。 */
  snapshot() {
    return { revision: channels.reduce((n, key) => n + this.versions[key], 0), settings: this.policy };
  }

  /** 写入成功后才替换运行中的凭据和版本。 */
  saveBot(channel: ChannelPlatform, value: BotSettings, revision: unknown) {
    return this.writes.run("channels", async () => {
      if (revision !== this.version(channel)) throw new ConfigConflict();
      const { credentials, options } = splitBotSettings(value);
      const result = await this.db.query(
        `UPDATE larkmesh.channel_config SET credentials=$2, options=$3, revision=revision+1, updated_at=now()
         WHERE channel=$1 AND revision=$4`, [channel, credentials, options, revision]);
      if (!result.rowCount) throw new ConfigConflict();
      this.versions[channel]++;
      applyBotSettings(this.config, channel, value);
    });
  }

  /** 一次表单提交可能修改多个渠道，事务提交后统一更新内存。 */
  savePolicy(settings: Policy, revision: number) {
    return this.writes.run("channels", async () => {
      if (revision !== this.snapshot().revision) return;
      const changed = channels.filter(key => !isDeepStrictEqual(settings[key], this.policy[key]));
      await this.db.transaction(async client => {
        for (const channel of changed) {
          const { enabled, ...access } = settings[channel];
          const result = await client.query(
            `UPDATE larkmesh.channel_config SET enabled=$2, access_policy=$3, revision=revision+1, updated_at=now()
             WHERE channel=$1 AND revision=$4`, [channel, enabled ?? false, access, this.version(channel)]);
          if (!result.rowCount) throw new ConfigConflict();
        }
      });
      for (const channel of changed) {
        this.versions[channel]++;
        this.config[channel].enabled = settings[channel].enabled ?? false;
      }
      this.policy = settings;
      return this.snapshot();
    });
  }
}
