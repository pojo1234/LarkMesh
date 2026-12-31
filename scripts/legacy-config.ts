/** 仅供 005 一次性导入使用，运行时不再解析旧业务环境变量。 */
import { resolve } from "node:path";
import {
  defaultAssistantName, dofinchEnv, loadPostgresConfig, modelApis, normalizeAssistantName,
  thinkingLevels, selected, validateModel, type Config,
} from "../packages/core/src/config.js";

/** 仅将不区分大小写的 true 解释为启用。 */
const bool = (value: string | undefined) => value?.toLowerCase() === "true";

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

/** 启动时只校验未被后台配置覆盖的环境参数。 */
export function loadLegacyConfig(
  env: NodeJS.ProcessEnv,
  { validateChannelCredentials = true, savedModel, validateWorkspace = true }: {
    validateChannelCredentials?: boolean;
    savedModel?: Config["pi"];
    validateWorkspace?: boolean;
  } = {},
): Config {
  const agentName = normalizeAssistantName((env.AGENT_NAME ?? defaultAssistantName).trim());
  if (!agentName || agentName.length > 80) throw new Error("AGENT_NAME 必须是 1 到 80 个字符");

  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效端口");

  const maxImageBytes = Number(env.FEISHU_MAX_IMAGE_BYTES ?? 8_000_000);
  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > 20_000_000) {
    throw new Error("FEISHU_MAX_IMAGE_BYTES 必须是 1 到 20000000 之间的整数");
  }

  const workspaceDir = dofinchEnv(env, "WORKSPACE_DIR")?.trim();
  const workspaceSkillsDir = dofinchEnv(env, "WORKSPACE_SKILLS_DIR")?.trim();
  if (validateWorkspace && workspaceSkillsDir && !workspaceDir) {
    throw new Error("设置 DOFINCH_WORKSPACE_SKILLS_DIR 时必须配置 DOFINCH_WORKSPACE_DIR");
  }

  const config: Config = {
    agentName,
    host: env.HOST ?? "0.0.0.0",
    port,
    ...loadPostgresConfig(env),
    dataDir: resolve(dofinchEnv(env, "DATA_DIR")?.trim() || ".data"),
    skillsDir: resolve(dofinchEnv(env, "SKILLS_DIR") ?? "skills"),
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
      url: dofinchEnv(env, "TRANSCRIPTION_URL")?.trim() || undefined,
      model: dofinchEnv(env, "TRANSCRIPTION_MODEL")?.trim() || "whisper-1",
      apiKey: dofinchEnv(env, "TRANSCRIPTION_API_KEY")?.trim() || undefined,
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
