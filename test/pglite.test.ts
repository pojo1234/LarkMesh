import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdminStore } from "../packages/core/src/admin/store.js";
import { ConfigConflict, loadEnvConfig, loadDatabaseConfig } from "../packages/core/src/config.js";
import { ConfigService } from "../packages/core/src/config-service.js";
import { openDatabase } from "../packages/database/src/index.js";
import { databaseDirectory, defaultDataDir, initDataPaths } from "../packages/core/src/storage.js";
import { initWorkspace } from "../packages/core/src/workspace.js";

test("本地模式按系统分层，显式 PostgreSQL 配置出错时不能切换为空库", () => {
  assert.equal(loadEnvConfig({}).databaseDriver, "pglite");
  assert.equal(loadEnvConfig({}).host, "127.0.0.1");
  assert.equal(loadDatabaseConfig({ DATABASE_URL: "postgres://localhost/test" }).databaseDriver, "postgres");
  assert.throws(() => loadDatabaseConfig({ DATABASE_DRIVER: "postgres" }), /DATABASE_URL/);
  assert.throws(() => loadDatabaseConfig({ DATABASE_URL: "" }), /DATABASE_URL/);
  assert.throws(() => loadDatabaseConfig({ DATABASE_DRIVER: "invalid" }), /DATABASE_DRIVER/);
  assert.equal(defaultDataDir({}, "darwin", "home"), join("home", "Library", "Application Support", "DoFinch"));
  assert.equal(defaultDataDir({ APPDATA: "app" }, "win32"), join("app", "DoFinch"));
  assert.equal(defaultDataDir({ XDG_DATA_HOME: "data" }, "linux"), join("data", "dofinch"));
});

test("新目录只有空缓存时沿用旧数据，两个目录都有数据库时优先 DoFinch", async t => {
  const home = await mkdtemp(join(tmpdir(), "dofinch-upgrade-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { APPDATA: home };
  const current = join(home, "DoFinch");
  const legacy = join(home, "LarkMesh");
  await mkdir(databaseDirectory(legacy), { recursive: true });
  assert.equal(defaultDataDir(env, "win32"), legacy);
  await mkdir(join(current, "Cache"), { recursive: true });
  assert.equal(defaultDataDir(env, "win32"), legacy);
  await mkdir(databaseDirectory(current));
  assert.equal(defaultDataDir(env, "win32"), current);
});

test("PGlite 独占目录、配置回滚、重启持久化和工作区隔离", async t => {
  const root = await mkdtemp(join(tmpdir(), "dofinch embedded "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "运行数据");
  const env = loadEnvConfig({ DATABASE_DRIVER: "pglite", DATABASE_URL: "postgres://invalid", LARKMESH_DATA_DIR: dataDir });
  let db = await openDatabase(env);
  try {
    await assert.rejects(openDatabase(env), /占用/);
    const paths = await initDataPaths(dataDir);
    await initWorkspace(paths, join(root, "workspace"));
    assert.ok(!(await readdir(dataDir)).includes("memory"));
    assert.equal((await ConfigService.load(db, env)).config.agentName, "松雀");
    const seed = await db.query("SELECT config FROM larkmesh.service_config WHERE section='assistant'");
    assert.deepEqual(seed.rows[0]?.config, { name: "松雀", instructions: "" });
    const legacy = { name: "LarkMesh", instructions: "保留自定义指令" };
    await db.query("UPDATE larkmesh.service_config SET config=$1 WHERE section='assistant'", [legacy]);
    const service = await ConfigService.load(db, env);
    assert.equal(service.config.agentName, "松雀");
    assert.equal(service.services.assistantInstructions, legacy.instructions);
    const saved = await db.query("SELECT config FROM larkmesh.service_config WHERE section='assistant'");
    assert.deepEqual(saved.rows[0]?.config, legacy);
    await assert.rejects(service.services.save("workspace", {
      revision: 1, enabled: true, rootDir: databaseDirectory(dataDir),
    }, service.config), /数据库/);
    assert.equal(service.services.describeSections(service.config).databaseDriver, "pglite");
    const stale = await ConfigService.load(db, env);
    await service.saveBot("wecom", { id: "local", secret: "test" }, service.version("wecom"));
    const policy = structuredClone(stale.snapshot());
    policy.settings.feishu.mode = policy.settings.wecom.mode = "restricted";
    await assert.rejects(stale.savePolicy(policy.settings, policy.revision), ConfigConflict);
    assert.equal((await ConfigService.load(db, env)).snapshot().settings.feishu.mode, "open");
    await service.savePolicy(policy.settings, service.snapshot().revision);
    const admin = new AdminStore(db);
    admin.record({ kind: "admin", operation: "test", status: "completed" });
    assert.equal((await admin.activity(null, "admin", null, null)).length, 1);
  } finally { await db.end(); }
  const upgraded = loadEnvConfig({ DATABASE_DRIVER: "pglite", DOFINCH_DATA_DIR: dataDir });
  db = await openDatabase(upgraded);
  try {
    const restored = await ConfigService.load(db, upgraded);
    assert.equal(restored.config.wecom.botId, "local");
    assert.equal(restored.snapshot().settings.feishu.mode, "restricted");
    assert.equal(restored.snapshot().settings.wecom.mode, "restricted");
    const history = await new AdminStore(db).activity(null, "admin", null, null);
    assert.match(JSON.stringify(history), /test/);
  } finally { await db.end(); }
});
