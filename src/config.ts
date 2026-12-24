/** 读取环境变量并校验渠道、数据库、模型和工作区的启动配置。 */
import { resolve } from "node:path";

/** 环境变量、后台校验和下拉列表共用同一份可选值。 */
export const modelApis = {
  "openai-responses": "OpenAI Responses",
  "openai-completions": "OpenAI Chat Completions",
  "anthropic-messages": "Anthropic Messages",
} as const;
export const thinkingLevels = { off: "关闭", minimal: "极低", low: "低", medium: "中", high: "高" } as const;
type ModelApi = keyof typeof modelApis;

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
    thinkingLevel: keyof typeof thinkingLevels;
    vision: boolean;
  };
}

/** 后台和 Pi 按同一顺序加载应用技能及可选的工作区技能。 */
export function skillPaths(skillsDir: string, workspace?: Config["workspace"]): string[] {
  return workspace?.skillsDir ? [skillsDir, workspace.skillsDir] : [skillsDir];
}

/** 仅将不区分大小写的 true 解释为启用。 */
const bool = (value: string | undefined) => value?.toLowerCase() === "true";

/** 仅用于可安全返回给管理员的配置错误。 */
export class ConfigError extends Error {}

/** 检查文本类型和长度，去掉两端空白。 */
export function configText(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.length > max || /[\p{Cc}]/u.test(value)) {
    throw new ConfigError(`${label}格式无效`);
  }
  return value.trim();
}

/** 将输入限定在当前分组支持的枚举值内。 */
export function selected<T extends string>(value: unknown, choices: Record<T, string>, label: string): T {
  if (typeof value !== "string" || !Object.hasOwn(choices, value)) throw new ConfigError(`${label}不受支持`);
  return value as T;
}

/** 环境变量与后台表单都只在启用模型时要求完整连接参数。 */
export function validateModel(model: Config["pi"]): Config["pi"] {
  if (model.enabled && (!model.modelId || !model.baseUrl || !model.apiKey)) {
    throw new ConfigError("启用模型需要模型 ID、服务地址和密钥");
  }
  return model;
}

/** 仅在后台未保存模型配置时读取并校验环境中的整组模型参数。 */
function environmentModel(env: NodeJS.ProcessEnv): Config["pi"] {
  return validateModel({
    enabled: bool(env.PI_ENABLED),
    provider: env.PI_MODEL_PROVIDER ?? "aigateway",
    modelId: env.PI_MODEL_ID,
    baseUrl: env.PI_MODEL_BASE_URL,
    api: selected(env.PI_MODEL_API ?? "openai-responses", modelApis, "PI_MODEL_API"),
    apiKey: env.PI_MODEL_API_KEY,
    thinkingLevel: selected(env.PI_THINKING_LEVEL ?? "medium", thinkingLevels, "PI_THINKING_LEVEL"),
    vision: bool(env.PI_MODEL_VISION),
  });
}

/** 初始化数据库只依赖连接配置，无需加载机器人、工作区或模型参数。 */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): Pick<Config, "databaseUrl" | "databaseSslMode"> {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("必须配置 DATABASE_URL");
  const databaseSslMode = env.DATABASE_SSL_MODE ?? "require";
  if (databaseSslMode !== "require" && databaseSslMode !== "disable") {
    throw new Error("DATABASE_SSL_MODE 必须是 require 或 disable");
  }
  return { databaseUrl, databaseSslMode };
}

/** 启动时只校验未被后台配置覆盖的环境参数。 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  { validateChannelCredentials = true, savedModel, validateWorkspace = true }: {
    validateChannelCredentials?: boolean;
    savedModel?: Config["pi"];
    validateWorkspace?: boolean;
  } = {},
): Config {
  const agentName = (env.AGENT_NAME ?? "LarkMesh").trim();
  if (!agentName || agentName.length > 80) throw new Error("AGENT_NAME 必须是 1 到 80 个字符");

  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效端口");

  const maxImageBytes = Number(env.FEISHU_MAX_IMAGE_BYTES ?? 8_000_000);
  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > 20_000_000) {
    throw new Error("FEISHU_MAX_IMAGE_BYTES 必须是 1 到 20000000 之间的整数");
  }

  const workspaceDir = env.LARKMESH_WORKSPACE_DIR?.trim();
  const workspaceSkillsDir = env.LARKMESH_WORKSPACE_SKILLS_DIR?.trim();
  if (validateWorkspace && workspaceSkillsDir && !workspaceDir) {
    throw new Error("设置 LARKMESH_WORKSPACE_SKILLS_DIR 时必须配置 LARKMESH_WORKSPACE_DIR");
  }

  const config: Config = {
    agentName,
    host: env.HOST ?? "0.0.0.0",
    port,
    ...loadDatabaseConfig(env),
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
    pi: savedModel ?? environmentModel(env),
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
  return config;
}
