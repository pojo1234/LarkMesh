/** 在后台统一编辑机器人凭据，各渠道仍使用自己的 SDK 配置字段。 */
import type { ChannelPlatform } from "../channels/channel.js";
import { ConfigError, configText, type Config } from "../config.js";

export interface BotSettings {
  id: string;
  secret: string;
  identityHint?: string;
  cardsEnabled?: boolean;
  maxImageBytes?: number;
}

/** 将渠道配置转换为后台表单字段。 */
export function settingsFor(config: Config, channel: ChannelPlatform): BotSettings {
  switch (channel) {
    case "feishu":
      return { id: config.feishu.appId ?? "", secret: config.feishu.appSecret ?? "", maxImageBytes: config.feishu.maxImageBytes, identityHint: config.feishu.botOpenId };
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
      Object.assign(config.feishu, { appId: settings.id, appSecret: settings.secret, maxImageBytes: settings.maxImageBytes ?? config.feishu.maxImageBytes, botOpenId: settings.identityHint });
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
export function parseBotSettings(channel: ChannelPlatform, input: Record<string, unknown>, previous?: BotSettings, allowEmpty = false): BotSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ConfigError("机器人配置格式无效");
  const id = configText(input.id ?? "", "应用 ID", 256);
  const replacement = configText(input.secret ?? "", "机器人密钥");
  const secret = replacement || (id === previous?.id ? previous.secret : "");
  if ((!id || !secret) && !(allowEmpty && !id && !secret)) throw new ConfigError("请填写应用 ID 和密钥，更换 ID 时需重新输入密钥");
  const settings: BotSettings = { id, secret };
  if (channel !== "wecom") settings.identityHint = configText(input.identityHint ?? "", "机器人标识", 256) || undefined;
  if (channel === "feishu") {
    const limit = input.maxImageBytes ?? previous?.maxImageBytes ?? 8_000_000;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20_000_000) {
      throw new ConfigError("图片限制须为 1 至 20000000 字节的整数");
    }
    settings.maxImageBytes = limit;
  }
  if (channel === "dingtalk") {
    if (input.cardsEnabled !== undefined && typeof input.cardsEnabled !== "boolean") {
      throw new ConfigError("钉钉 AI 卡片配置格式无效");
    }
    settings.cardsEnabled = input.cardsEnabled ?? previous?.cardsEnabled ?? false;
  }
  return settings;
}

/** 返回配置版本和密钥状态，隐藏密钥正文。 */
export function describeBotSettings(config: Config, channel: ChannelPlatform, revision: number) {
  const { secret, ...details } = settingsFor(config, channel);
  return { ...details, hasSecret: Boolean(secret), revision };
}
