import assert from "node:assert/strict";
import test from "node:test";
import { FeishuDirectory } from "../packages/core/src/channels/feishu/directory.js";
import type { FeishuGateway } from "../packages/core/src/channels/feishu/client.js";

const gateway = (request: (url: string, params: Record<string, unknown>) => unknown) => ({
  async requestBot(_method: string, url: string, params: Record<string, unknown>) { return request(url, params); },
}) as unknown as Pick<FeishuGateway, "requestBot">;

test("searches paginated scopes, nested departments and users beyond 500, deduplicates and caches", async () => {
  const calls: string[] = [];
  const directory = new FeishuDirectory(gateway((url, params) => {
    calls.push(`${url}:${params.page_token ?? ""}`);
    if (url.endsWith("/scopes")) return params.page_token
      ? { department_ids: ["deptB"], user_ids: ["ou_direct"], has_more: false }
      : { department_ids: ["deptA"], has_more: true, page_token: "scope2" };
    if (url.endsWith("/users")) return { items: [{ open_id: "ou_owner", name: "管理员" }] };
    if (url.endsWith("/users/find_by_department")) {
      if (params.department_id === "deptA") {
        const page = Number(params.page_token ?? 0);
        return {
          items: Array.from({ length: 50 }, (_, i) => ({ open_id: `ou_${page * 50 + i}`, name: `员工${page * 50 + i}` })),
          has_more: page < 10, page_token: page < 10 ? String(page + 1) : undefined,
        };
      }
      if (params.department_id === "deptB") return { items: [{ open_id: "ou_target", name: "陆云杰", nickname: "阿杰" }] };
      if (params.department_id === "deptC") return { items: [{ open_id: "ou_target", name: "陆云杰", email: "luyunjie@example.com" }] };
    }
    if (url.endsWith("deptA/children")) return params.page_token
      ? { items: [{ open_department_id: "deptC" }], has_more: false }
      : { items: [{ open_department_id: "deptB" }], has_more: true, page_token: "children2" };
    if (url.endsWith("/children")) return { items: [{ open_department_id: "deptA" }] };
    if (url.includes("/users/batch?")) {
      assert.equal(url, "/open-apis/contact/v3/users/batch?user_ids=ou_direct");
      return { items: [{ open_id: "ou_direct", name: "独立授权" }] };
    }
    throw new Error(`unexpected ${url}`);
  }));
  const [result, alias] = await Promise.all([directory.search("陆 云杰"), directory.search("阿杰")]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.users, [{ openId: "ou_target", name: "陆云杰" }]);
  assert.equal(result.scannedUsers, 553);
  assert.equal(alias.users[0]?.openId, "ou_target");
  const callCount = calls.length;
  assert.equal((await directory.search("luyunjie@example.com")).users[0]?.openId, "ou_target");
  assert.equal((await directory.search("员工", 10)).totalMatches, 550);
  assert.equal((await directory.search("员工", 10)).truncated, true);
  assert.equal(calls.length, callCount);
  assert.equal(calls.filter((url) => url.endsWith("/scopes:")).length, 1);
});

test("returns partial coverage when a department fails or a pagination cursor repeats", async () => {
  let scopeCalls = 0;
  const directory = new FeishuDirectory(gateway((url) => {
    if (url.endsWith("/scopes")) {
      scopeCalls += 1;
      return { department_ids: ["deptA"], has_more: true, page_token: "same" };
    }
    if (url.endsWith("/users")) return { items: [{ open_id: "ou_known", name: "陆云杰" }] };
    if (url.endsWith("/users/find_by_department")) throw new Error("无部门权限");
    if (url.endsWith("/children")) return { items: [] };
    throw new Error("unexpected");
  }));
  const result = await directory.search("陆云杰");
  assert.equal(result.complete, false);
  assert.equal(result.totalMatches, 1);
  assert.equal(scopeCalls, 2);
  assert.match(result.warnings.join("\n"), /分页游标/);
  assert.match(result.warnings.join("\n"), /无部门权限/);
});

test("does not report full coverage for user-group-only grants", async () => {
  const directory = new FeishuDirectory(gateway((url) => url.endsWith("/scopes") ? { group_ids: ["group1"] } : { items: [] }));
  const result = await directory.search("某人");
  assert.equal(result.complete, false);
  assert.equal(result.totalMatches, 0);
  assert.match(result.warnings[0] ?? "", /用户组/);
  await assert.rejects(directory.search("  "), /不能为空/);
});

test("reports missing profile fields instead of claiming a complete negative match", async () => {
  const directory = new FeishuDirectory(gateway((url) => {
    if (url.endsWith("/scopes")) return { user_ids: ["ou_hidden"] };
    return { items: [{ open_id: "ou_hidden" }] };
  }));
  const result = await directory.search("陆云杰");
  assert.equal(result.complete, false);
  assert.equal(result.totalMatches, 0);
  assert.match(result.warnings.join("\n"), /姓名和邮箱均不可见/);
});
