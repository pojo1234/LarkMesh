import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { loadConfig, type Config, type ModelApi } from "../config.js";
import { defaultAssistantInstructions } from "../conversation/instructions.js";
import { atomicWrite, readJson } from "../storage.js";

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
type Settings = Partial<GroupSettings>;

export class ServiceSettingsError extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ServiceSettingsError("配置格式无效");
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 4096): string {
  if (typeof value !== "string" || value.length > max || /[\p{Cc}]/u.test(value)) {
    throw new ServiceSettingsError(`${label}格式无效`);
  }
  return value.trim();
}

function selected<T extends string>(value: unknown, choices: readonly T[], label: string): T {
  const option = choices.find((item) => item === value);
  if (!option) throw new ServiceSettingsError(`${label}不受支持`);
  return option;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ServiceSettingsError(`${label}格式无效`);
  return value;
}

function url(value: unknown, label: string): string | undefined {
  const source = text(value, label);
  if (!source) return;
  try {
    const target = new URL(source);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.hash || target.search) {
      throw new Error("invalid endpoint");
    }
    return target.href.replace(/\/+$/, "");
  } catch {
    throw new ServiceSettingsError(`${label}必须为不含账号、密码、查询参数或片段的 HTTP(S) URL`);
  }
}

const modelApis: readonly ModelApi[] = ["openai-responses", "openai-completions", "anthropic-messages"];
const thinkingLevels = ["off", "minimal", "low", "medium", "high"] as const;

function parseModel(value: unknown, previous?: Model): Model {
  const data = object(value);
  const enabled = bool(data.enabled, "模型开关");
  const provider = text(data.provider, "模型提供方", 100);
  const modelId = text(data.modelId ?? "", "模型 ID", 256) || undefined;
  const baseUrl = url(data.baseUrl ?? "", "模型地址");
  const apiKey = text(data.apiKey ?? "", "模型密钥") || previous?.apiKey;
  if (!provider) throw new ServiceSettingsError("请输入模型提供方");
  if (enabled && (!modelId || !baseUrl || !apiKey)) throw new ServiceSettingsError("启用模型需要模型 ID、服务地址和密钥");
  return { enabled, provider, modelId, baseUrl, apiKey,
    api: selected(data.api, modelApis, "模型协议"),
    thinkingLevel: selected(data.thinkingLevel, thinkingLevels, "思考级别"),
    vision: bool(data.vision, "视觉开关") };
}

function directory(value: unknown, label: string): string {
  const path = text(value, label);
  if (!path) throw new ServiceSettingsError(`请输入${label}`);
  return resolve(path);
}

async function requireDirectory(path: string, label: string): Promise<void> {
  const exists = await stat(path).catch(() => undefined);
  if (!exists?.isDirectory()) throw new ServiceSettingsError(`${label}不存在或不可访问`);
}

function parseGroup(section: ServiceSection, input: unknown, previous: GroupSettings[ServiceSection] | undefined) {
  const data = object(input);
  switch (section) {
    case "assistant": {
      const { instructions } = data;
      if (typeof instructions !== "string" || instructions.length > assistantMaxLength ||
          /[\p{Cc}]/u.test(instructions.replace(/[\r\n\t]/g, ""))) {
        throw new ServiceSettingsError(`助手设定须为不超过 ${assistantMaxLength} 个字符的文本`);
      }
      return { instructions: instructions.replace(/\r\n?/g, "\n").trim() };
    }
    case "model": return parseModel(data, previous as Model | undefined);
    case "transcription": {
      const endpoint = url(data.url ?? "", "转写地址");
      const model = text(data.model, "转写模型", 256);
      if (!model) throw new ServiceSettingsError("请输入转写模型");
      return { url: endpoint, model, apiKey: text(data.apiKey ?? "", "转写密钥") || (previous as Transcription | undefined)?.apiKey };
    }
    case "skills": return { directory: directory(data.directory, "Skill 目录") };
    case "workspace": {
      if (!bool(data.enabled ?? Boolean(data.rootDir), "Workspace 开关")) return {};
      const saved = previous as GroupSettings["workspace"] | undefined;
      const rawRoot = text(data.rootDir ?? "", "Workspace 目录");
      const rawSkills = text(data.skillsDir ?? "", "Workspace Skill 目录");
      const rootDir = directory(rawRoot || saved?.rootDir || "", "Workspace 目录");
      const skillsDir = rawSkills ? resolve(rootDir, rawSkills) : !rawRoot || rootDir === saved?.rootDir ? saved?.skillsDir : undefined;
      return { rootDir, skillsDir: data.clearSkills === true ? undefined : skillsDir };
    }
  }
}

function fromConfig(config: Config): GroupSettings {
  return { assistant: { instructions: "" }, model: config.pi, transcription: config.transcription, skills: { directory: config.skillsDir }, workspace: config.workspace ?? {} };
}

function publicUrl(value?: string) {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch { return ""; }
}

export class ServiceSettingsStore {
  private queue = Promise.resolve();
  private constructor(private readonly path: string, private settings: Settings) {}

  static async open(root: string) {
    const path = join(root, "service-settings.json");
    const content = await readJson<Settings>(path);
    const settings: Settings = {};
    for (const section of serviceSections) {
      if (content?.[section] === undefined) continue;
      Object.assign(settings, { [section]: parseGroup(section, content[section], undefined) });
    }
    return new ServiceSettingsStore(path, settings);
  }

  load(env: NodeJS.ProcessEnv): Config {
    const config = loadConfig(env, false, !this.settings.model, !this.settings.workspace);
    const { model, transcription, skills, workspace } = this.settings;
    if (model) config.pi = model;
    if (transcription) config.transcription = transcription;
    if (skills) config.skillsDir = skills.directory;
    if (workspace) config.workspace = workspace.rootDir ? { rootDir: workspace.rootDir, skillsDir: workspace.skillsDir } : undefined;
    return config;
  }

  get assistantInstructions(): string {
    return this.settings.assistant?.instructions ?? "";
  }

  private describeSections(active: Config) {
    const baseline = fromConfig(active);
    const candidate = { ...baseline, ...this.settings };
    const equal = (left: GroupSettings[ServiceSection], right: GroupSettings[ServiceSection]) => {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
      return keys.every((key) => (left as unknown as Record<string, unknown>)[key] ===
        (right as unknown as Record<string, unknown>)[key]);
    };
    const meta = (section: ServiceSection) => ({
      source: this.settings[section] ? "console" : "environment",
      restartRequired: this.settings[section] !== undefined &&
        !equal(candidate[section], baseline[section]),
    });
    const { apiKey: _modelKey, ...model } = candidate.model;
    const { apiKey: _transcriptionKey, ...transcription } = candidate.transcription;
    return {
      assistant: { instructions: this.assistantInstructions, defaultInstructions: defaultAssistantInstructions(active.agentName),
        maxLength: assistantMaxLength, restartRequired: false },
      model: { ...model, baseUrl: publicUrl(model.baseUrl), hasKey: Boolean(_modelKey), ...meta("model") },
      transcription: { ...transcription, url: publicUrl(transcription.url), hasKey: Boolean(_transcriptionKey), ...meta("transcription") },
      skills: { directory: candidate.skills.directory, ...meta("skills") },
      workspace: { enabled: Boolean(candidate.workspace.rootDir), hasSkills: Boolean(candidate.workspace.skillsDir), ...meta("workspace") },
    };
  }

  describe(active: Config) {
    const sections = this.describeSections(active);
    const { skills, diagnostics } = loadSkills({
      cwd: active.workspace?.rootDir ?? active.dataDir,
      agentDir: join(active.dataDir, "pi-agent"),
      skillPaths: [active.skillsDir, ...(active.workspace?.skillsDir ? [active.workspace.skillsDir] : [])],
      includeDefaults: false,
    });
    const isWorkspaceSkill = (path: string) => active.workspace?.skillsDir && (path === active.workspace.skillsDir || path.startsWith(active.workspace.skillsDir + "/"));
    return {
      ...sections,
      skills: {
        ...sections.skills,
        activeDirectory: active.skillsDir,
        workspaceConfigured: Boolean(active.workspace?.skillsDir),
        items: skills.map((skill) => ({
          name: skill.name,
          source: isWorkspaceSkill(skill.filePath) ? "Workspace" : "Skill 目录",
          invocation: skill.disableModelInvocation ? "command" : "agent",
        })).sort((a, b) => a.name.localeCompare(b.name)),
        issueCount: diagnostics.length,
      },
    };
  }

  save(section: ServiceSection, input: unknown, active: Config): Promise<void> {
    const write = this.queue.then(async () => {
      const previous = this.settings[section] ?? fromConfig(active)[section];
      const value = parseGroup(section, input, previous);
      if ("instructions" in value && value.instructions === defaultAssistantInstructions(active.agentName)) {
        value.instructions = "";
      }
      if (section === "skills") await requireDirectory((value as GroupSettings["skills"]).directory, "Skill 目录");
      if (section === "workspace") {
        const { rootDir, skillsDir } = value as GroupSettings["workspace"];
        if (rootDir) await requireDirectory(rootDir, "Workspace 目录");
        if (skillsDir) await requireDirectory(skillsDir, "Workspace Skill 目录");
      }
      const next = { ...this.settings, [section]: value };
      await atomicWrite(this.path, JSON.stringify(next));
      this.settings = next;
    });
    this.queue = write.catch(() => {});
    return write;
  }

  async testModel(input: unknown, active: Config, request: typeof fetch = fetch) {
    const draft = parseModel({ ...object(input), enabled: true }, this.settings.model ?? active.pi);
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
    throw new ServiceSettingsError("模型服务不可达或连接超时，请检查服务地址和网络");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ServiceSettingsError(`模型服务返回 HTTP ${response.status}，请检查协议、模型 ID 和密钥`);
  }
  let result: unknown;
  try { result = await response.json(); } catch { throw new ServiceSettingsError("模型服务没有返回有效的 JSON 响应"); }
  const payload = object(result);
  const expected = model.api === "openai-responses" ? "output" : model.api === "openai-completions" ? "choices" : "content";
  if (payload.error || !Array.isArray(payload[expected])) throw new ServiceSettingsError("模型响应与所选协议不匹配");
  return { durationMs: Date.now() - start, modelId: model.modelId, api: model.api };
}
