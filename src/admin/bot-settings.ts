/** 在后台统一编辑机器人凭据，各渠道仍使用自己的 SDK 配置字段。 */
import { join } from "node:path";
import { channels, type ChannelPlatform } from "../channels/channel.js";
import { ConfigError, configText, type Config } from "../config.js";
import { SettingsFile } from "../storage.js";

interface BotSettings {
  id: string;
  secret: string;
  identityHint?: string;
  cardsEnabled?: boolean;
}

type SavedSettings = Record<ChannelPlatform, BotSettings>;

/** 将渠道配置转换为后台表单字段。 */
export function settingsFor(config: Config, channel: ChannelPlatform): BotSettings {
  switch (channel) {
    case "feishu":
      return { id: config.feishu.appId ?? "", secret: config.feishu.appSecret ?? "", identityHint: config.feishu.botOpenId };
    case "wecom":
      return { id: config.wecom.botId ?? "", secret: config.wecom.secret ?? "" };
    case "dingtalk":
      return {
        id: config.dingtalk.clientId ?? "", secret: config.dingtalk.clientSecret ?? "",
        identityHint: config.dingtalk.robotCode, cardsEnabled: config.dingtalk.cardsEnabled,
      };
  }
}

/** 将已校验的凭据写回运行配置，供下一次建连使用。 */
export function applyBotSettings(config: Config, channel: ChannelPlatform, settings: BotSettings): void {
  switch (channel) {
    case "feishu":
      Object.assign(config.feishu, { appId: settings.id, appSecret: settings.secret, botOpenId: settings.identityHint });
      break;
    case "wecom":
      Object.assign(config.wecom, { botId: settings.id, secret: settings.secret });
      break;
    case "dingtalk":
      Object.assign(config.dingtalk, { clientId: settings.id, clientSecret: settings.secret, robotCode: settings.identityHint, cardsEnabled: settings.cardsEnabled ?? false });
      break;
  }
}

/** 校验渠道专属参数，密钥留空时沿用原值。 */
export function parseBotSettings(channel: ChannelPlatform, input: Record<string, unknown>, previous?: BotSettings): BotSettings {
  const id = configText(input.id, "应用 ID", 256);
  const replacement = configText(input.secret ?? "", "机器人密钥");
  const secret = replacement || (id === previous?.id ? previous.secret : "");
  if (!id || !secret) throw new ConfigError("请填写应用 ID 和密钥，更换 ID 时需重新输入密钥");
  const settings: BotSettings = { id, secret };
  if (channel !== "wecom") settings.identityHint = configText(input.identityHint ?? "", "机器人标识", 256) || undefined;
  if (channel === "dingtalk") {
    if (input.cardsEnabled !== undefined && typeof input.cardsEnabled !== "boolean") {
      throw new ConfigError("钉钉 AI 卡片配置格式无效");
    }
    settings.cardsEnabled = input.cardsEnabled ?? previous?.cardsEnabled ?? false;
  }
  return settings;
}

/** 机器人密钥保存在服务数据目录，后台读接口只返回是否已配置。 */
export class BotSettingsStore {
  /** 使用已校验的各渠道凭据文件。 */
  private constructor(private readonly file: SettingsFile<SavedSettings>) {}

  /** 加载本地保存的配置，按渠道重新校验。 */
  static async open(root: string): Promise<BotSettingsStore> {
    const file = await SettingsFile.open<SavedSettings>(join(root, "channel-credentials.json"), channels,
      (channel, value) => parseBotSettings(channel, { ...value }));
    return new BotSettingsStore(file);
  }

  /** 只返回后台保存的覆盖值，未配置时由调用方回退到环境变量。 */
  get(channel: ChannelPlatform): BotSettings | undefined {
    return this.file.current[channel];
  }

  /** 在队列内读取最新值，落盘成功后才替换内存快照。 */
  update(channel: ChannelPlatform, change: (previous?: BotSettings) => BotSettings): Promise<BotSettings> {
    return this.file.update(channel, change);
  }
}

/** 返回配置来源和密钥状态，隐藏密钥正文。 */
export function describeBotSettings(config: Config, channel: ChannelPlatform, stored: boolean) {
  const { secret, ...details } = settingsFor(config, channel);
  return { ...details, hasSecret: Boolean(secret), source: stored ? "console" : "environment" };
}
