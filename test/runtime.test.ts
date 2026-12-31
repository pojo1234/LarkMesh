import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startRuntime } from "../packages/core/src/runtime.js";

test("桌面 Runtime 随机端口、访问认证、配置恢复和重复停止", async t => {
  const root = await mkdtemp(join(tmpdir(), "dofinch-runtime-"));
  const old = process.env.DOFINCH_DEFAULT_WORKSPACE;
  process.env.DOFINCH_DEFAULT_WORKSPACE = join(root, "work");
  t.after(async () => {
    if (old === undefined) delete process.env.DOFINCH_DEFAULT_WORKSPACE;
    else process.env.DOFINCH_DEFAULT_WORKSPACE = old;
    await rm(root, { recursive: true, force: true });
  });
  const config = { databaseDriver: "pglite" as const, dataDir: join(root, "runtime"), host: "127.0.0.1", port: 0 };
  for (const token of ["first", "second"]) {
    const service = await startRuntime(config, { token });
    const base = "http://127.0.0.1:" + service.port;
    const headers = { "X-DoFinch-Token": token, "Content-Type": "application/json" };
    try {
      assert.equal((await fetch(base + "/admin")).status, 403);
      assert.equal((await fetch(base + "/admin/api/services", { headers: { "X-LarkMesh-Token": "wrong" } })).status, 403);
      assert.equal((await fetch(base + "/ready", { headers: { "X-LarkMesh-Token": token } })).status, 200);
      assert.equal((await fetch(base + "/ready", { headers: { "X-DoFinch-Token": "wrong", "X-LarkMesh-Token": token } })).status, 403);
      for (const path of ["/admin", "/admin/platform/desktop.js", "/admin/console.js", "/admin/home.css", "/ready"]) {
        assert.equal((await fetch(base + path, { headers })).status, 200);
      }
      if (token === "first") {
        const home = await fetch(base + "/admin", { headers });
        assert.match(await home.text(), /<title>松雀 DoFinch<\/title>/);
        for (const asset of ["dofinch", "pines"]) {
          const image = await fetch(base + "/admin/" + asset + ".svg", { headers });
          assert.equal(image.headers.get("content-type"), "image/svg+xml");
          assert.match(await image.text(), /^<svg/);
        }
        const response = await fetch(base + "/admin/api/services/assistant", {
          method: "PUT", headers, body: JSON.stringify({ revision: 1, name: "重启测试", instructions: "test" }),
        });
        assert.equal(response.status, 200);
      } else {
        const result = await fetch(base + "/admin/api/runtime", { headers });
        assert.equal((await result.json() as { agentName: string }).agentName, "重启测试");
      }
    } finally {
      await Promise.all([service.stop(), service.stop()]);
    }
  }
});
