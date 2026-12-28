/** 配置草稿的短请求探测。不保存、不发业务消息，也不创建第二条正在使用的企微连接。 */
import { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigError, type Config } from "../config.js";
import type { ChannelPlatform } from "../channels/channel.js";
import { DingtalkOpenApi } from "../channels/dingtalk/openapi.js";
import { parseBotSettings, settingsFor, type BotSettings } from "./bot-settings.js";

async function probe(run: (signal: AbortSignal) => Promise<string>) {
  const start = Date.now();
  const signal = AbortSignal.timeout(12000);
  try {
    const message = await Promise.race([run(signal), new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
    return { message, durationMs: Date.now() - start };
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(signal.aborted ? "连接超时，请检查网络、地址或代理配置。" : "连接失败，请核对网络和服务凭据。");
  }
}

function authenticate(bot: BotSettings, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const client = new WSClient({
      botId: bot.id, secret: bot.secret, maxReconnectAttempts: 0,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    let done = false;
    const finish = (success = false) => {
      if (done) return;
      done = true;
      client.disconnect();
      if (success) resolve("企微长连接认证成功，测试连接已关闭。");
      else reject(new ConfigError("企微认证失败，请检查 Bot ID、Secret 和长连接模式。"));
    };
    client.on("authenticated", () => finish(true));
    client.on("error", () => finish());
    client.on("disconnected", () => finish());
    signal.addEventListener("abort", () => finish(), { once: true });
    client.connect();
  });
}

export function testBot(channel: ChannelPlatform, input: Record<string,unknown>, config: Config,
  connected: boolean, request = fetch) {
  const saved = settingsFor(config, channel);
  const bot = parseBotSettings(channel, input, saved);
  return probe(async signal => {
    if (channel === "wecom") {
      if (config.wecom.enabled && saved.id === bot.id) {
        if (saved.secret !== bot.secret) throw new ConfigError("请先关闭当前企微渠道，再测试同一 Bot ID 的新密钥，以免挤掉在线连接。");
        if (!connected) throw new ConfigError("当前企微长连接未认证，请检查凭据与连接状态。");
        return "当前企微长连接已认证（复用在线状态，未重复连接）。";
      }
      return authenticate(bot, signal);
    }
    if (channel === "dingtalk") {
      const api = new DingtalkOpenApi(bot.id, bot.secret);
      try { await api.accessToken(); }
      catch { throw new ConfigError("钉钉令牌获取失败，请检查 Client ID、Client Secret 和网络。"); }
      finally { api.close(); }
      return "钉钉应用认证成功。未验证 Stream 订阅或业务权限。";
    }
    const base = "https://open.feishu.cn/open-apis";
    const auth = await request(base + "/auth/v3/tenant_access_token/internal", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal, redirect: "error",
      body: JSON.stringify({ app_id: bot.id, app_secret: bot.secret }),
    });
    const token = await auth.json() as { tenant_access_token?: string; code?: number };
    if (!auth.ok || token.code !== 0 || !token.tenant_access_token) throw new ConfigError("飞书认证失败，请核对 App ID 和 App Secret。");
    const response = await request(base + "/bot/v3/info", {
      headers: { Authorization: "Bearer " + token.tenant_access_token }, signal, redirect: "error",
    });
    const info = await response.json() as { code?: number; bot?: { open_id?: string; app_name?: string } };
    if (!response.ok || info.code !== 0 || !info.bot?.open_id) throw new ConfigError("已获得令牌，但无法读取机器人身份。请启用机器人能力并发布应用。");
    if (bot.identityHint && bot.identityHint !== info.bot.open_id) throw new ConfigError("机器人 Open ID 与飞书返回的身份不符。");
    return "飞书认证成功，机器人：" + (info.bot.app_name || info.bot.open_id) + "。未验证事件订阅或业务权限。";
  });
}

/** 使用一秒空白 WAV 验证实际转写接口，不采集用户音频。 */
export function testSpeech(settings: Config["transcription"], request = fetch) {
  return probe(async signal => {
    if (!settings.url) throw new ConfigError("请填写语音转写接口地址。");
    const wav = Buffer.alloc(32044);
    wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(32000, 40);
    const body = new FormData();
    body.set("file", new Blob([Uint8Array.from(wav)], { type: "audio/wav" }), "test.wav");
    body.set("model", settings.model);
    const response = await request(settings.url, { method: "POST", body, signal, redirect: "error",
      headers: settings.apiKey ? { Authorization: "Bearer " + settings.apiKey } : undefined });
    if (!response.ok) throw new ConfigError(`转写接口返回 HTTP ${response.status}，请检查地址、模型、密钥及静音支持。`);
    const data = await response.json().catch(() => null) as { text?: unknown } | null;
    if (typeof data?.text !== "string") throw new ConfigError("转写接口未返回标准 text 字段。");
    return "转写接口已接受测试音频并返回有效响应。";
  });
}
