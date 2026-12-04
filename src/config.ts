import { resolve } from "node:path";

export type ModelApi = "openai-responses" | "openai-completions" | "anthropic-messages";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  skillsDir: string;
  feishu: {
    enabled: boolean;
    appId?: string;
    appSecret?: string;
    botOpenId?: string;
    maxImageBytes: number;
  };
  pi: {
    enabled: boolean;
    provider: string;
    modelId?: string;
    baseUrl?: string;
    api: ModelApi;
    apiKey?: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high";
    vision: boolean;
  };
}

const bool = (value: string | undefined) => value?.toLowerCase() === "true";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效端口");

  const api = (env.PI_MODEL_API ?? "openai-responses") as ModelApi;
  if (!["openai-responses", "openai-completions", "anthropic-messages"].includes(api)) {
    throw new Error("PI_MODEL_API 不受支持");
  }

  const thinkingLevel = (env.PI_THINKING_LEVEL ?? "medium") as Config["pi"]["thinkingLevel"];
  if (!["off", "minimal", "low", "medium", "high"].includes(thinkingLevel)) {
    throw new Error("PI_THINKING_LEVEL 不受支持");
  }

  const maxImageBytes = Number(env.FEISHU_MAX_IMAGE_BYTES ?? 8_000_000);
  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > 20_000_000) {
    throw new Error("FEISHU_MAX_IMAGE_BYTES 必须是 1 到 20000000 之间的整数");
  }

  const config: Config = {
    host: env.HOST ?? "0.0.0.0",
    port,
    dataDir: resolve(env.XIAOBEN_DATA_DIR ?? ".data"),
    skillsDir: resolve(env.XIAOBEN_SKILLS_DIR ?? "skills"),
    feishu: {
      enabled: bool(env.FEISHU_ENABLED),
      appId: env.FEISHU_APP_ID,
      appSecret: env.FEISHU_APP_SECRET,
      botOpenId: env.FEISHU_BOT_OPEN_ID,
      maxImageBytes,
    },
    pi: {
      enabled: bool(env.PI_ENABLED),
      provider: env.PI_MODEL_PROVIDER ?? "xiaoben",
      modelId: env.PI_MODEL_ID,
      baseUrl: env.PI_MODEL_BASE_URL,
      api,
      apiKey: env.PI_MODEL_API_KEY,
      thinkingLevel,
      vision: bool(env.PI_MODEL_VISION),
    },
  };

  if (
    config.feishu.enabled
    && (!config.feishu.appId || !config.feishu.appSecret || !config.feishu.botOpenId)
  ) {
    throw new Error(
      "FEISHU_ENABLED=true 时必须配置 FEISHU_APP_ID/FEISHU_APP_SECRET/FEISHU_BOT_OPEN_ID",
    );
  }
  if (config.pi.enabled && (!config.pi.modelId || !config.pi.baseUrl || !config.pi.apiKey)) {
    throw new Error("PI_ENABLED=true 时必须配置模型 ID、Base URL 和 API Key");
  }
  return config;
}
