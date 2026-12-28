import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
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
  assert.equal(defaultDataDir({}, "darwin", "home"), join("home", "Library", "Application Support", "LarkMesh"));
  assert.equal(defaultDataDir({ APPDATA: "app" }, "win32"), join("app", "LarkMesh"));
  assert.equal(defaultDataDir({ XDG_DATA_HOME: "data" }, "linux"), join("data", "larkmesh"));
});

test("PGlite 独占目录、配置回滚、重启持久化和工作区隔离", async t => {
  const root = await mkdtemp(join(tmpdir(), "lm embedded "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "运行数据");
  const env = loadEnvConfig({ DATABASE_DRIVER: "pglite", DATABASE_URL: "postgres://invalid", LARKMESH_DATA_DIR: dataDir });
  let db = await openDatabase(env);
  try {
    await assert.rejects(openDatabase(env), /占用/);
    const paths = await initDataPaths(dataDir);
    await initWorkspace(paths, join(root, "workspace"));
    assert.ok(!(await readdir(dataDir)).includes("memory"));
    const service = await ConfigService.load(db, env);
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
  db = await openDatabase(env);
  try {
    const restored = await ConfigService.load(db, env);
    assert.equal(restored.config.wecom.botId, "local");
    assert.equal(restored.snapshot().settings.feishu.mode, "restricted");
    assert.equal(restored.snapshot().settings.wecom.mode, "restricted");
    const history = await new AdminStore(db).activity(null, "admin", null, null);
    assert.match(JSON.stringify(history), /test/);
  } finally { await db.end(); }
});
