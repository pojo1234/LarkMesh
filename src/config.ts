/** 运行配置类型、部署变量和后台校验规则。 */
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
}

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
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): Pick<Config, "databaseUrl" | "databaseSslMode"> {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("必须配置 DATABASE_URL");
  const databaseSslMode = env.DATABASE_SSL_MODE ?? "require";
  if (databaseSslMode !== "require" && databaseSslMode !== "disable") {
    throw new Error("DATABASE_SSL_MODE 必须是 require 或 disable");
  }
  return { databaseUrl, databaseSslMode };
}

export type EnvConfig = Pick<Config, "host" | "port" | "databaseUrl" | "databaseSslMode" | "dataDir">;

export function loadEnvConfig(env: NodeJS.ProcessEnv): EnvConfig {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效端口");
  return { ...loadDatabaseConfig(env), host: env.HOST ?? "0.0.0.0", port, dataDir: resolve(env.LARKMESH_DATA_DIR ?? ".data") };
}

export class ConfigConflict extends Error {
  constructor() { super("配置已经被更新，请刷新后重试"); }
}
