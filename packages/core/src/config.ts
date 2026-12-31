import type { PostgresConfig, StorageConfig } from "../../shared/src/storage.js";
/** 运行配置类型、部署变量和后台校验规则。 */
import { defaultDataDir } from "./storage.js";
import { resolve } from "node:path";

export const defaultAssistantName = "松雀";

/** 将旧版默认值映射到新名称，不批量改写数据库或用户的自定义名称。 */
export function normalizeAssistantName(name: string) {
  return name === "LarkMesh" ? defaultAssistantName : name;
}

/** 新部署使用 DOFINCH_*。保留原名称兼容旧 .env 和部署清单。 */
export function dofinchEnv(env: NodeJS.ProcessEnv, key: string) {
  return env[`DOFINCH_${key}`] ?? env[`LARKMESH_${key}`];
}

/** 环境变量、后台校验和下拉列表共用同一份可选值。 */
export const modelApis = {
  "openai-responses": "OpenAI Responses",
  "openai-completions": "OpenAI Chat Completions",
  "anthropic-messages": "Anthropic Messages",
} as const;
export const thinkingLevels = { off: "关闭", minimal: "极低", low: "低", medium: "中", high: "高" } as const;
type ModelApi = keyof typeof modelApis;

export type EnvConfig = StorageConfig & { host: string; port: number };

export type Config = EnvConfig & {
  agentName: string;
  skillsDir: string;
  workspaceMode?: import("./workspace.js").WorkspaceMode;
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
};

/** 与默认的 skills 目录相同，按服务启动目录定位随项目发布的排查命令。 */
export const bundledIssueSkill = resolve("skills/issue-analysis/SKILL.md");

/** 后台和 Pi 共用顺序。Pi 对同名技能保留首项，只在自定义目录之后补入内置命令。 */
export function skillPaths(skillsDir: string, workspace?: Config["workspace"]): string[] {
  const paths = workspace?.skillsDir ? [skillsDir, workspace.skillsDir] : [skillsDir];
  if (!paths.includes(resolve("skills"))) paths.push(bundledIssueSkill);
  return paths;
}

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

/** 初始化数据库只依赖连接配置，无需加载机器人、工作区或模型参数。 */
export function loadPostgresConfig(env: NodeJS.ProcessEnv = process.env): PostgresConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("必须配置 DATABASE_URL");
  const databaseSslMode = env.DATABASE_SSL_MODE ?? "require";
  if (databaseSslMode !== "require" && databaseSslMode !== "disable") {
    throw new Error("DATABASE_SSL_MODE 必须是 require 或 disable");
  }
  return { databaseDriver: "postgres", databaseUrl, databaseSslMode };
}

export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): StorageConfig {
  const driver = env.DATABASE_DRIVER ?? (env.DATABASE_URL !== undefined ? "postgres" : "pglite");
  const root = dofinchEnv(env, "DATA_DIR")?.trim();
  if (driver === "postgres") return { ...loadPostgresConfig(env), dataDir: resolve(root || ".data") };
  if (driver !== "pglite") throw new Error("DATABASE_DRIVER 必须是 postgres 或 pglite");
  return { databaseDriver: "pglite", dataDir: resolve(root || defaultDataDir(env)) };
}

export function loadEnvConfig(env: NodeJS.ProcessEnv): EnvConfig {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效端口");
  const storage = loadDatabaseConfig(env);
  return { ...storage, host: env.HOST ?? (storage.databaseDriver === "pglite" ? "127.0.0.1" : "0.0.0.0"), port };
}

export class ConfigConflict extends Error {
  constructor() { super("配置已经被更新，请刷新后重试"); }
}
