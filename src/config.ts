import { resolve } from "node:path";

export type ModelApi = "openai-responses" | "openai-completions" | "anthropic-messages";

export interface Config {
  agentName: string;
  host: string;
  port: number;
  databaseUrl: string;
  databaseSslMode: "require" | "disable";
  dataDir: string;
  skillsDir: string;
  workspace?: {
    rootDir: string;
    skillsDir?: string;
  };
  feishu: {
    enabled: boolean;
    appId?: string;
    appSecret?: string;
    botOpenId?: string;
    maxImageBytes: number;
  };
  wecom: {
    enabled: boolean;
    botId?: string;
    secret?: string;
  };
  dingtalk: {
    enabled: boolean;
    clientId?: string;
    clientSecret?: string;
    robotCode?: string;
    cardsEnabled: boolean;
  };
  transcription: { url?: string; model: string; apiKey?: string };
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
/** 从环境变量加载配置，并在启动阶段拒绝缺失凭据或越界参数。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, validateChannelCredentials = true, validateModel = true, validateWorkspace = true): Config {
  const databaseSslMode = env.DATABASE_SSL_MODE ?? "require";
  if (databaseSslMode !== "require" && databaseSslMode !== "disable") {
    throw new Error("DATABASE_SSL_MODE 必须是 require 或 disable");
  }
  const agentName = (env.AGENT_NAME ?? "LarkMesh").trim();
  if (!agentName || agentName.length > 80) throw new Error("AGENT_NAME 必须是 1 到 80 个字符");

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

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("必须配置 DATABASE_URL");

  const workspaceDir = env.LARKMESH_WORKSPACE_DIR?.trim();
  const workspaceSkillsDir = env.LARKMESH_WORKSPACE_SKILLS_DIR?.trim();
  if (validateWorkspace && workspaceSkillsDir && !workspaceDir) {
    throw new Error("设置 LARKMESH_WORKSPACE_SKILLS_DIR 时必须配置 LARKMESH_WORKSPACE_DIR");
  }

  const config: Config = {
    agentName,
    host: env.HOST ?? "0.0.0.0",
    port,
    databaseUrl,
    databaseSslMode,
    dataDir: resolve(env.LARKMESH_DATA_DIR ?? ".data"),
    skillsDir: resolve(env.LARKMESH_SKILLS_DIR ?? "skills"),
    workspace: workspaceDir
      ? { rootDir: resolve(workspaceDir), skillsDir: workspaceSkillsDir ? resolve(workspaceSkillsDir) : undefined }
      : undefined,
    feishu: {
      enabled: bool(env.FEISHU_ENABLED),
      appId: env.FEISHU_APP_ID,
      appSecret: env.FEISHU_APP_SECRET,
      botOpenId: env.FEISHU_BOT_OPEN_ID,
      maxImageBytes,
    },
    wecom: {
      enabled: bool(env.WECOM_ENABLED),
      botId: env.WECOM_BOT_ID?.trim(),
      secret: env.WECOM_SECRET?.trim(),
    },
    dingtalk: {
      enabled: bool(env.DINGTALK_ENABLED),
      clientId: env.DINGTALK_CLIENT_ID?.trim(),
      clientSecret: env.DINGTALK_CLIENT_SECRET?.trim(),
      robotCode: env.DINGTALK_ROBOT_CODE?.trim(),
      cardsEnabled: bool(env.DINGTALK_CARDS_ENABLED),
    },
    transcription: {
      url: env.LARKMESH_TRANSCRIPTION_URL?.trim() || undefined,
      model: env.LARKMESH_TRANSCRIPTION_MODEL?.trim() || "whisper-1",
      apiKey: env.LARKMESH_TRANSCRIPTION_API_KEY?.trim() || undefined,
    },
    pi: {
      enabled: bool(env.PI_ENABLED),
      provider: env.PI_MODEL_PROVIDER ?? "aigateway",
      modelId: env.PI_MODEL_ID,
      baseUrl: env.PI_MODEL_BASE_URL,
      api,
      apiKey: env.PI_MODEL_API_KEY,
      thinkingLevel,
      vision: bool(env.PI_MODEL_VISION),
    },
  };

  if (validateChannelCredentials && config.feishu.enabled && (!config.feishu.appId || !config.feishu.appSecret)) {
    throw new Error("FEISHU_ENABLED=true 时必须配置 FEISHU_APP_ID/FEISHU_APP_SECRET");
  }
  if (validateChannelCredentials && config.wecom.enabled && (!config.wecom.botId || !config.wecom.secret)) {
    throw new Error("WECOM_ENABLED=true 时必须配置 WECOM_BOT_ID/WECOM_SECRET");
  }
  if (validateChannelCredentials && config.dingtalk.enabled && (!config.dingtalk.clientId || !config.dingtalk.clientSecret)) {
    throw new Error("DINGTALK_ENABLED=true 时必须配置 DINGTALK_CLIENT_ID/DINGTALK_CLIENT_SECRET");
  }
  if (validateModel && config.pi.enabled && (!config.pi.modelId || !config.pi.baseUrl || !config.pi.apiKey)) {
    throw new Error("PI_ENABLED=true 时必须配置模型 ID、Base URL 和 API Key");
  }
  return config;
}
