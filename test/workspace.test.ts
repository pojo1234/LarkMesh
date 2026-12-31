import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initDataPaths } from "../packages/core/src/storage.js";
import { defaultWorkspace, initWorkspace, WorkspaceAccess } from "../packages/core/src/workspace.js";

test("默认工作区保留原有路径，显式工作区和 DoFinch 名称分别优先", async t => {
  const home = await mkdtemp(join(tmpdir(), "dofinch-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const current = join(home, ".dofinch", "workspace");
  const legacy = join(home, ".larkmesh", "workspace");
  assert.equal(defaultWorkspace({}, home), current);
  await mkdir(legacy, { recursive: true });
  assert.equal(defaultWorkspace({}, home), legacy);
  await mkdir(current, { recursive: true });
  assert.equal(defaultWorkspace({}, home), current);
  const env = { LARKMESH_DEFAULT_WORKSPACE: join(home, "custom") };
  assert.equal(defaultWorkspace(env, home), env.LARKMESH_DEFAULT_WORKSPACE);
  assert.equal(defaultWorkspace({ ...env, DOFINCH_DEFAULT_WORKSPACE: legacy }, home), legacy);
});

test("首次迁移保留原记忆，切换工作区不重复导入", async t => {
  const base = await mkdtemp(join(tmpdir(), "dofinch-memory-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const data = await initDataPaths(join(base, "runtime"));
  const original = data.longTermMemory;
  await writeFile(original, "legacy");
  await initWorkspace(data, join(base, "first"));
  assert.equal(await readFile(original, "utf8"), "legacy");
  assert.equal(await readFile(data.longTermMemory, "utf8"), "legacy");
  const next = await initDataPaths(data.root);
  await initWorkspace(next, join(base, "second"));
  assert.notEqual(await readFile(next.longTermMemory, "utf8"), "legacy");
  assert.equal(next.sessions, data.sessions);
});

test("外部目录按实际路径审批，区分单次、会话、只读和撤销", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "dofinch-access-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const data = await initDataPaths(join(base, "runtime"));
  const root = await initWorkspace(data, join(base, "workspace"));
  const access = await WorkspaceAccess.open(root, "workspace", data.root);
  const ctx = { session: "one", origin: "test" };
  const file = join(data.sessions, "example");
  await writeFile(file, "text");
  await symlink(data.sessions, join(root, "link"));
  const request = async (action: string, session = "one") => {
    let notify!: () => void;
    const ready = new Promise<void>(resolve => { notify = resolve; });
    const task = access.authorize("link/example", "read", { ...ctx, session, notify });
    await ready;
    const pending = access.snapshot().pending[0]!;
    assert.equal(pending.target, file);
    await access.update({ action, id: pending.id });
    return task;
  };
  assert.equal(await request("once"), file);
  assert.equal(await request("session"), file);
  assert.equal(await access.authorize(file, "read", ctx), file);
  await assert.rejects(request("deny", "two"), /拒绝/);
  await access.update({ action: "add", path: data.sessions });
  const reopened = await WorkspaceAccess.open(root, "readonly", data.root);
  assert.equal(reopened.snapshot().grants.length, 1);
  assert.equal(await reopened.authorize(file, "read", ctx), file);
  await assert.rejects(reopened.authorize("inside", "write", ctx), /只读/);
  await reopened.update({ action: "revoke", path: data.sessions });
  assert.deepEqual(reopened.snapshot().grants, []);
});
