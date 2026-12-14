import { join } from "node:path";
import type { ChannelPlatform } from "../conversation/channel.js";
import type { Config } from "../config.js";
import { atomicWrite, readJson } from "../storage.js";
import { channels } from "./policy.js";

export interface BotSettings {
  id: string;
  secret: string;
  identityHint?: string;
  cardsEnabled?: boolean;
}

type SavedSettings = Partial<Record<ChannelPlatform, BotSettings>>;

export class BotSettingsError extends Error {}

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

function value(input: unknown, max: number): string {
  if (typeof input !== "string" || input.length > max || /[\p{Cc}]/u.test(input)) {
    throw new BotSettingsError("机器人配置格式无效");
  }
  return input.trim();
}

export function parseBotSettings(channel: ChannelPlatform, input: Record<string, unknown>, previous?: BotSettings): BotSettings {
  const id = value(input.id, 256);
  const replacement = value(input.secret ?? "", 4096);
  const secret = replacement || (id === previous?.id ? previous.secret : "");
  if (!id || !secret) throw new BotSettingsError("请填写应用 ID 和密钥，更换 ID 时需重新输入密钥");
  const settings: BotSettings = { id, secret };
  if (channel !== "wecom") settings.identityHint = value(input.identityHint ?? "", 256) || undefined;
  if (channel === "dingtalk") {
    if (input.cardsEnabled !== undefined && typeof input.cardsEnabled !== "boolean") {
      throw new BotSettingsError("钉钉 AI 卡片配置格式无效");
    }
    settings.cardsEnabled = input.cardsEnabled ?? previous?.cardsEnabled ?? false;
  }
  return settings;
}

/** 机器人密钥保存在服务数据目录，后台读接口只返回是否已配置。 */
export class BotSettingsStore {
  private queue = Promise.resolve();

  private constructor(private readonly path: string, private settings: SavedSettings) {}

  static async open(root: string): Promise<BotSettingsStore> {
    const path = join(root, "channel-credentials.json");
    const stored = await readJson<SavedSettings>(path);
    const settings: SavedSettings = {};
    for (const channel of channels) {
      const item = stored?.[channel];
      if (item !== undefined) settings[channel] = parseBotSettings(channel, { ...item });
    }
    return new BotSettingsStore(path, settings);
  }

  get(channel: ChannelPlatform): BotSettings | undefined {
    return this.settings[channel];
  }

  update(channel: ChannelPlatform, change: (previous?: BotSettings) => BotSettings): Promise<BotSettings> {
    const write = this.queue.then(async () => {
      const settings = change(this.settings[channel]);
      const next = { ...this.settings, [channel]: settings };
      await atomicWrite(this.path, JSON.stringify(next));
      this.settings = next;
      return settings;
    });
    this.queue = write.then(() => {}, () => {});
    return write;
  }
}

export function describeBotSettings(config: Config, channel: ChannelPlatform, stored: boolean) {
  const { secret, ...details } = settingsFor(config, channel);
  return { ...details, hasSecret: Boolean(secret), source: stored ? "console" : "environment" };
}
