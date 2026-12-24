/** 管理模型、转写、技能、工作区和助手指令，区分已保存的值与当前运行配置。 */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import {
  ConfigError, configText, loadConfig, modelApis, selected, skillPaths, thinkingLevels, validateModel, type Config,
} from "../config.js";
import { defaultAssistantInstructions } from "../conversation/instructions.js";
import { sameSettings, SettingsFile } from "../storage.js";

export const serviceSections = ["model", "transcription", "skills", "workspace", "assistant"] as const;
export type ServiceSection = typeof serviceSections[number];
type Model = Config["pi"];
type Transcription = Config["transcription"];
const assistantMaxLength = 8_000;

type GroupSettings = {
  assistant: { instructions: string };
  model: Model;
  transcription: Transcription;
  skills: { directory: string };
  workspace: { rootDir?: string; skillsDir?: string };
};

/** 只接受对象形式的配置分组。 */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError("配置格式无效");
  return value as Record<string, unknown>;
}

/** 拒绝用字符串或数字代替布尔开关。 */
function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ConfigError(`${label}格式无效`);
  return value;
}

/** 规范化服务地址并校验协议。 */
function url(value: unknown, label: string): string | undefined {
  const source = configText(value, label);
  if (!source) return;
  try {
    const target = new URL(source);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.hash || target.search) {
      throw new Error("invalid endpoint");
    }
    return target.href.replace(/\/+$/, "");
  } catch {
    throw new ConfigError(`${label}必须为不含账号、密码、查询参数或片段的 HTTP(S) URL`);
  }
}

/** 验证模型协议和推理参数，允许复用已存密钥。 */
function parseModel(data: Record<string, unknown>, previous?: Model): Model {
  const enabled = bool(data.enabled, "模型开关");
  const provider = configText(data.provider, "模型提供方", 100);
  const modelId = configText(data.modelId ?? "", "模型 ID", 256) || undefined;
  const baseUrl = url(data.baseUrl ?? "", "模型地址");
  const apiKey = configText(data.apiKey ?? "", "模型密钥") || previous?.apiKey;
  if (!provider) throw new ConfigError("请输入模型提供方");
  return validateModel({ enabled, provider, modelId, baseUrl, apiKey,
    api: selected(data.api, modelApis, "模型协议"),
    thinkingLevel: selected(data.thinkingLevel, thinkingLevels, "思考级别"),
    vision: bool(data.vision, "视觉开关") });
}

/** 将目录配置规范化为本地路径。 */
function directory(value: unknown, label: string): string {
  const path = configText(value, label);
  if (!path) throw new ConfigError(`请输入${label}`);
  return resolve(path);
}

/** 在保存前确认配置指向可用目录。 */
async function requireDirectory(path: string, label: string): Promise<void> {
  const exists = await stat(path).catch(() => undefined);
  if (!exists?.isDirectory()) throw new ConfigError(`${label}不存在或不可访问`);
}

/** 启动和保存时都检查已配置的工作区及其技能目录。 */
export async function validateWorkspace({ rootDir, skillsDir }: GroupSettings["workspace"]) {
  if (rootDir) await requireDirectory(rootDir, "Workspace 目录");
  if (skillsDir) await requireDirectory(skillsDir, "Workspace Skill 目录");
}

/** 按分组选择校验规则，避免无关字段覆盖其他配置。 */
function parseGroup(section: ServiceSection, input: unknown, previous: GroupSettings[ServiceSection] | undefined) {
  const data = object(input);
  switch (section) {
    case "assistant": {
      const { instructions } = data;
      if (typeof instructions !== "string" || instructions.length > assistantMaxLength ||
          /[\p{Cc}]/u.test(instructions.replace(/[\r\n\t]/g, ""))) {
        throw new ConfigError(`助手设定须为不超过 ${assistantMaxLength} 个字符的文本`);
      }
      return { instructions: instructions.replace(/\r\n?/g, "\n").trim() };
    }
    case "model": return parseModel(data, previous as Model | undefined);
    case "transcription": {
      const endpoint = url(data.url ?? "", "转写地址");
      const model = configText(data.model, "转写模型", 256);
      if (!model) throw new ConfigError("请输入转写模型");
      return { url: endpoint, model, apiKey: configText(data.apiKey ?? "", "转写密钥") || (previous as Transcription | undefined)?.apiKey };
    }
    case "skills": return { directory: directory(data.directory, "Skill 目录") };
    case "workspace": {
      if (!bool(data.enabled ?? Boolean(data.rootDir), "Workspace 开关")) return {};
      const saved = previous as GroupSettings["workspace"] | undefined;
      const rawRoot = configText(data.rootDir ?? "", "Workspace 目录");
      const rawSkills = configText(data.skillsDir ?? "", "Workspace Skill 目录");
      const rootDir = directory(rawRoot || saved?.rootDir || "", "Workspace 目录");
      const skillsDir = rawSkills ? resolve(rootDir, rawSkills) : !rawRoot || rootDir === saved?.rootDir ? saved?.skillsDir : undefined;
      return { rootDir, skillsDir: data.clearSkills === true ? undefined : skillsDir };
    }
  }
}

/** 把运行配置映射为后台配置分组。 */
function fromConfig(config: Config): GroupSettings {
  return { assistant: { instructions: "" }, model: config.pi, transcription: config.transcription, skills: { directory: config.skillsDir }, workspace: config.workspace ?? {} };
}

/** 仅返回服务来源和路径，去掉查询参数及凭据。 */
function publicUrl(value?: string) {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch { return ""; }
}

/** 负责配置分组的持久化、脱敏展示和模型连通性测试。 */
export class ServiceSettingsStore {
  /** 使用已校验的服务配置文件。 */
  private constructor(private readonly file: SettingsFile<GroupSettings>) {}

  /** 从数据目录加载并重新校验各配置分组。 */
  static async open(root: string) {
    const file = await SettingsFile.open<GroupSettings>(join(root, "service-settings.json"), serviceSections,
      (section, value) => parseGroup(section, value, undefined));
    return new ServiceSettingsStore(file);
  }

  /** 以环境变量为基础，应用后台已保存的分组。 */
  load(env: NodeJS.ProcessEnv): Config {
    const { model, transcription, skills, workspace } = this.file.current;
    const config = loadConfig(env, { validateChannelCredentials: false, savedModel: model, validateWorkspace: !workspace });
    if (transcription) config.transcription = transcription;
    if (skills) config.skillsDir = skills.directory;
    if (workspace) config.workspace = workspace.rootDir ? { rootDir: workspace.rootDir, skillsDir: workspace.skillsDir } : undefined;
    return config;
  }

  /** 每轮读取最新助手指令，空值表示使用默认文案。 */
  get assistantInstructions(): string {
    return this.file.current.assistant?.instructions ?? "";
  }

  /** 生成脱敏的配置摘要并标记尚未生效的修改。 */
  describeSections(active: Config) {
    const baseline = fromConfig(active);
    const candidate = { ...baseline, ...this.file.current };
    /** 区分配置来源和需要重启才生效的变更。 */
    const meta = (section: ServiceSection) => ({
      source: this.file.current[section] ? "console" : "environment",
      restartRequired: this.file.current[section] !== undefined &&
        !sameSettings(candidate[section], baseline[section]),
    });
    const { apiKey: _modelKey, ...model } = candidate.model;
    const { apiKey: _transcriptionKey, ...transcription } = candidate.transcription;
    return {
      assistant: { instructions: this.assistantInstructions, defaultInstructions: defaultAssistantInstructions(active.agentName),
        maxLength: assistantMaxLength, restartRequired: false },
      model: { ...model, modelApis, thinkingLevels, baseUrl: publicUrl(model.baseUrl), hasKey: Boolean(_modelKey), ...meta("model") },
      transcription: { ...transcription, url: publicUrl(transcription.url), hasKey: Boolean(_transcriptionKey), ...meta("transcription") },
      skills: { directory: candidate.skills.directory, ...meta("skills") },
      workspace: { enabled: Boolean(candidate.workspace.rootDir), ...meta("workspace") },
    };
  }

  /** 补充当前实际加载的技能来源和诊断数量。 */
  describe(active: Config) {
    const sections = this.describeSections(active);
    const { skills, diagnostics } = loadSkills({
      cwd: active.workspace?.rootDir ?? active.dataDir,
      agentDir: join(active.dataDir, "pi-agent"),
      skillPaths: skillPaths(active.skillsDir, active.workspace),
      includeDefaults: false,
    });
    /** 按完整目录边界识别工作区技能。 */
    const isWorkspaceSkill = (path: string) => active.workspace?.skillsDir && (path === active.workspace.skillsDir || path.startsWith(active.workspace.skillsDir + "/"));
    return {
      ...sections,
      skills: {
        ...sections.skills,
        activeDirectory: active.skillsDir,
        items: skills.map((skill) => ({
          name: skill.name,
          source: isWorkspaceSkill(skill.filePath) ? "Workspace" : "Skill 目录",
          invocation: skill.disableModelInvocation ? "command" : "agent",
        })).sort((a, b) => a.name.localeCompare(b.name)),
        issueCount: diagnostics.length,
      },
    };
  }

  /** 按顺序验证和保存单个分组，失败时保留原配置。 */
  async save(section: ServiceSection, input: unknown, active: Config): Promise<void> {
    await this.file.update(section, async (saved) => {
      const previous = saved ?? fromConfig(active)[section];
      const value = parseGroup(section, input, previous);
      if ("instructions" in value && value.instructions === defaultAssistantInstructions(active.agentName)) {
        value.instructions = "";
      }
      if (section === "skills") await requireDirectory((value as GroupSettings["skills"]).directory, "Skill 目录");
      if (section === "workspace") await validateWorkspace(value as GroupSettings["workspace"]);
      return value;
    });
  }

  /** 用表单草稿测试模型连接，不持久化草稿。 */
  async testModel(input: unknown, active: Config, request: typeof fetch = fetch) {
    const draft = parseModel({ ...object(input), enabled: true }, this.file.current.model ?? active.pi);
    return testModelConnection(draft, request);
  }
}

/** 发送一条最短的模型请求，验证指定协议、认证和模型 ID。 */
async function testModelConnection(model: Model, request: typeof fetch) {
  const path = model.api === "anthropic-messages" ? "v1/messages"
    : model.api === "openai-responses" ? "responses" : "chat/completions";
  const base = model.baseUrl!;
  const target = `${base}/${path}`;
  const headers: Record<string, string> = model.api === "anthropic-messages"
    ? { "x-api-key": model.apiKey!, "anthropic-version": "2023-06-01" }
    : { authorization: `Bearer ${model.apiKey}` };
  const body = model.api === "openai-responses"
    ? { model: model.modelId, input: "Reply OK.", max_output_tokens: 16, store: false }
    : { model: model.modelId, messages: [{ role: "user", content: "Reply OK." }],
      ...(model.api === "openai-completions" ? { max_completion_tokens: 16 } : { max_tokens: 16 }) };
  const start = Date.now();
  let response: Response;
  try {
    response = await request(target, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12_000), redirect: "error",
    });
  } catch {
    throw new ConfigError("模型服务不可达或连接超时，请检查服务地址和网络");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ConfigError(`模型服务返回 HTTP ${response.status}，请检查协议、模型 ID 和密钥`);
  }
  let result: unknown;
  try { result = await response.json(); } catch { throw new ConfigError("模型服务没有返回有效的 JSON 响应"); }
  const payload = object(result);
  const expected = model.api === "openai-responses" ? "output" : model.api === "openai-completions" ? "choices" : "content";
  if (payload.error || !Array.isArray(payload[expected])) throw new ConfigError("模型响应与所选协议不匹配");
  return { durationMs: Date.now() - start, modelId: model.modelId, api: model.api };
}
