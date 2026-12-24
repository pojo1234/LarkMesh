import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig, loadDatabaseConfig } from "../src/config.js";

const database = { DATABASE_URL: "postgresql://test:test@localhost/test" };

test("初始化数据库不依赖模型、机器人或工作区配置", () => {
  const env = { ...database, PI_MODEL_API: "invalid", FEISHU_ENABLED: "true", LARKMESH_WORKSPACE_SKILLS_DIR: "skills" };
  assert.deepEqual(loadDatabaseConfig(env), { databaseUrl: database.DATABASE_URL, databaseSslMode: "require" });
  assert.throws(() => loadConfig(env), /LARKMESH_WORKSPACE_DIR/);
});

test("requires PostgreSQL for structured runtime state", () => {
  assert.throws(() => loadConfig({}), /DATABASE_URL/);
  assert.equal(loadConfig(database).databaseSslMode, "require");
  assert.equal(loadConfig({ ...database, DATABASE_SSL_MODE: "disable" }).databaseSslMode, "disable");
  assert.throws(() => loadConfig({ ...database, DATABASE_SSL_MODE: "off" }), /DATABASE_SSL_MODE/);
});

test("requires only app credentials when Feishu is enabled", () => {
  assert.doesNotThrow(
    () => loadConfig({ ...database, FEISHU_ENABLED: "true", FEISHU_APP_ID: "cli_a", FEISHU_APP_SECRET: "secret" }),
  );
  assert.throws(
    () => loadConfig({ ...database, FEISHU_ENABLED: "true", FEISHU_APP_ID: "cli_a" }),
    /FEISHU_APP_SECRET/,
  );
});

test("rejects an unsafe image size limit", () => {
  assert.throws(() => loadConfig({ ...database, FEISHU_MAX_IMAGE_BYTES: "20000001" }), /FEISHU_MAX_IMAGE_BYTES/);
});

test("loads the LarkMesh project settings and configurable agent name", () => {
  const config = loadConfig({
    ...database,
    AGENT_NAME: "业务助手",
    LARKMESH_DATA_DIR: "runtime-data",
    LARKMESH_SKILLS_DIR: "runtime-skills",
  });
  assert.equal(config.agentName, "业务助手");
  assert.match(config.dataDir, /runtime-data$/);
  assert.match(config.skillsDir, /runtime-skills$/);
  assert.equal(config.pi.provider, "aigateway");
});

test("loads an optional Workspace Skill directory when a Workspace is configured", () => {
  const config = loadConfig({
    ...database,
    LARKMESH_WORKSPACE_DIR: "local-life-workspace",
    LARKMESH_WORKSPACE_SKILLS_DIR: "local-life-workspace/.agents/skills",
  });
  assert.match(config.workspace?.rootDir ?? "", /local-life-workspace$/);
  assert.match(config.workspace?.skillsDir ?? "", /local-life-workspace\/.agents\/skills$/);
  assert.equal(loadConfig({ ...database, LARKMESH_WORKSPACE_DIR: "local-life-workspace" }).workspace?.skillsDir, undefined);
  assert.throws(
    () => loadConfig({ ...database, LARKMESH_WORKSPACE_SKILLS_DIR: "local-life-workspace/.agents/skills" }),
    /必须配置 LARKMESH_WORKSPACE_DIR/,
  );
});
