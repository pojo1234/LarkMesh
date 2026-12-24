import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ServiceSettingsStore, validateWorkspace } from "../src/admin/service-settings.js";
import { loadConfig, skillPaths } from "../src/config.js";
import { conversationInstructions } from "../src/conversation/instructions.js";

const env = { DATABASE_URL: "postgresql://localhost/test", PI_MODEL_API_KEY: "existing-key" };
const model = {
  enabled: true, provider: "sandbox", modelId: "demo", baseUrl: "http://localhost:18100/v1",
  api: "openai-responses", thinkingLevel: "low", vision: true, apiKey: "",
};

test("服务配置独立保存，密钥不回显且留空保留，Workspace 不返回路径", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-service-settings-"));
  try {
    const store = await ServiceSettingsStore.open(root);
    const active = loadConfig(env);
    const workspace = join(root, "private-workspace");
    const skills = join(root, "shared-skills");
    await mkdir(join(skills, "test-skill"), { recursive: true });
    await writeFile(join(skills, "test-skill", "SKILL.md"), "---\nname: test-skill\ndescription: Testing skill\n---\nTest.");
    await mkdir(workspace);
    await Promise.all([
      store.save("model", model, active),
      store.save("transcription", { url: "https://speech.example/v1/audio/transcriptions", model: "whisper-1", apiKey: "speech-key" }, active),
      store.save("skills", { directory: skills }, active),
      store.save("workspace", { enabled: true, rootDir: workspace }, active),
    ]);
    await store.save("transcription", { url: "https://speech.example/v1/audio/transcriptions", model: "new-model", apiKey: "" }, active);
    const pending = store.describe(active);
    assert.equal(pending.model.restartRequired, true);
    assert.equal(pending.model.modelApis[pending.model.api], "OpenAI Responses");
    assert.equal(pending.model.thinkingLevels[pending.model.thinkingLevel], "低");
    assert.throws(() => loadConfig({ ...env, PI_MODEL_API: "constructor" }), /不受支持/);
    await assert.rejects(store.save("model", { ...model, thinkingLevel: "constructor" }, active), /不受支持/);
    assert.equal(pending.workspace.restartRequired, true);
    const exposed = JSON.stringify(pending);
    for (const privateValue of ["existing-key", "speech-key", workspace]) assert.ok(!exposed.includes(privateValue));
    const reopened = await ServiceSettingsStore.open(root);
    const effective = reopened.load(env);
    assert.equal(effective.pi.apiKey, "existing-key");
    const stale = { DATABASE_URL: env.DATABASE_URL, PI_ENABLED: "true", PI_MODEL_API: "obsolete", PI_THINKING_LEVEL: "obsolete" };
    assert.deepEqual(reopened.load(stale).pi, effective.pi);
    assert.throws(() => loadConfig(stale), /PI_MODEL_API/);
    assert.throws(() => loadConfig({ ...env, PI_THINKING_LEVEL: "obsolete" }), /PI_THINKING_LEVEL/);
    assert.equal(effective.transcription.apiKey, "speech-key");
    assert.equal(effective.transcription.model, "new-model");
    assert.equal(effective.workspace?.rootDir, workspace);
    assert.equal("items" in reopened.describeSections(effective).skills, false);
    const status = reopened.describe(effective);
    assert.equal(status.model.restartRequired, false);
    assert.equal(status.workspace.restartRequired, false);
    assert.deepEqual(status.skills.items, [{ name:"test-skill", source:"Skill 目录", invocation:"agent" }]);
    assert.equal((await stat(join(root, "service-settings.json"))).mode & 0o777, 0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("模型测试使用当前表单和保存的密钥，遵守 API 协议，不修改配置", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-model-test-"));
  try {
    const store = await ServiceSettingsStore.open(root);
    const active = loadConfig(env);
    for (const [api, baseUrl, path, result] of [
      ["openai-responses", "https://example.test/v1", "/v1/responses", { output: [] }],
      ["openai-completions", "https://example.test/v1", "/v1/chat/completions", { choices: [] }],
      ["anthropic-messages", "https://example.test", "/v1/messages", { content: [] }],
    ] as const) {
      const status = await store.testModel({ ...model, api, baseUrl }, active, async (input, init) => {
        assert.equal(new URL(String(input)).pathname, path);
        assert.equal(init?.redirect, "error");
        const headers = new Headers(init?.headers);
        assert.equal(api === "anthropic-messages" ? headers.get("x-api-key") : headers.get("authorization"),
          api === "anthropic-messages" ? "existing-key" : "Bearer existing-key");
        assert.equal(JSON.parse(String(init?.body)).model, "demo");
        return Response.json(result);
      });
      assert.equal(status.api, api);
    }
    await assert.rejects(store.testModel(model, active, async () => Response.json({ message: "private-value" }, { status: 401 })), {
      message: "模型服务返回 HTTP 401，请检查协议、模型 ID 和密钥",
    });
    await assert.rejects(stat(join(root, "service-settings.json")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("助手设定保存后立即用于系统提示词，支持多行和恢复默认", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-assistant-settings-"));
  try {
    const store = await ServiceSettingsStore.open(root);
    const active = store.load(env);
    const instructions = "你是行政助手。\n用简洁的中文回答。";
    const prompt = () => conversationInstructions(active.agentName, store.assistantInstructions, "wecom");
    const defaultInstructions = store.describe(active).assistant.defaultInstructions;
    assert.ok(prompt().startsWith(defaultInstructions));
    await store.save("assistant", { instructions: defaultInstructions }, active);
    assert.equal(store.assistantInstructions, "");
    await store.save("assistant", { instructions: `  ${instructions.replace("\n", "\r\n")}  ` }, active);
    assert.equal(store.describe(active).assistant.restartRequired, false);
    assert.ok(prompt().startsWith(instructions));
    assert.match(prompt(), /当前渠道为企业微信/);
    assert.match(prompt(), /通用运行规则/);
    assert.doesNotMatch(prompt(), /conversation_history|feishu_im/);
    await assert.rejects(store.save("assistant", { instructions: "x".repeat(8_001) }, active));
    const reopened = await ServiceSettingsStore.open(root);
    assert.equal(reopened.assistantInstructions, instructions);
    await store.save("assistant", { instructions: " \n " }, active);
    assert.ok(prompt().startsWith(defaultInstructions));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("启动和保存共用工作区校验，技能目录按应用和工作区顺序加载", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-workspace-"));
  try {
    const store = await ServiceSettingsStore.open(root);
    const active = store.load(env);
    const draft = { enabled: true, rootDir: root, skillsDir: "extra" };
    const workspace = { rootDir: root, skillsDir: join(root, "extra") };
    await assert.rejects(validateWorkspace(workspace), /Workspace Skill 目录/);
    await assert.rejects(store.save("workspace", draft, active), /Workspace Skill 目录/);
    assert.equal(store.load(env).workspace, undefined);
    await mkdir(workspace.skillsDir);
    await store.save("workspace", draft, active);
    await validateWorkspace(workspace);
    assert.deepEqual(skillPaths(active.skillsDir), [active.skillsDir]);
    assert.deepEqual(skillPaths(active.skillsDir, store.load(env).workspace), [active.skillsDir, workspace.skillsDir]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
