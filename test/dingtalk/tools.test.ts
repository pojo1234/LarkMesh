import assert from "node:assert/strict";
import test from "node:test";
import { DingtalkGateway } from "../../src/channels/dingtalk/client.js";
import { createDingtalkDirectoryTool } from "../../src/channels/dingtalk/tools/directory.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "../../src/channels/dingtalk/tools/tables.js";

const source = () => ({
  platform: "dingtalk" as const, senderOpenId: "staff", messageId: "msg", chatId: "cid", chatType: "group", scope: "scope",
});

test("钉钉表格使用发起人 Union ID、限定区域，并保留多维表分页参数", async () => {
  const requests: Array<{ path: string; data: unknown; method: string | undefined; query: unknown }> = [];
  const gateway = {
    async resolveOperatorId(staffId: string) {
      assert.equal(staffId, "staff");
      return "actor-union";
    },
    async requestApi(path: string, data: unknown, method?: string, query?: Record<string, string>) {
      requests.push({ path, data, method, query });
      return path.endsWith("/list") ? { records: [], hasMore: true, nextToken: "next" } : { values: [["研发"]] };
    },
  };
  const sheets = createDingtalkSheetsTool(gateway, source);
  const aiTable = createDingtalkAiTableTool(gateway, source);
  await sheets.execute("1", { action: "read_range", workbookId: "book", sheetId: "sheet", range: "a1:b3" });
  assert.deepEqual(requests[0], {
    path: "/v1.0/doc/workbooks/book/sheets/sheet/ranges/A1%3AB3", data: {}, method: "GET", query: { operatorId: "actor-union" },
  });
  await assert.rejects(sheets.execute("2", { action: "read_range", workbookId: "book", sheetId: "sheet", range: "A1:Z1000" }), /1000/);
  const records = await aiTable.execute("3", { action: "list_records", baseId: "base", sheet: "项目表", fields: ["名称"], pageSize: 20, nextToken: "cursor" });
  assert.deepEqual(records.details, { records: [], hasMore: true, nextToken: "next" });
  assert.deepEqual(requests[1], {
    path: `/v1.0/notable/bases/base/sheets/${encodeURIComponent("项目表")}/records/list`,
    data: { maxResults: 20, fieldIdOrNames: ["名称"], nextToken: "cursor" },
    method: "POST", query: { operatorId: "actor-union" },
  });
});

test("钉钉通讯录保留分页并过滤手机号等字段", async () => {
  const config = { enabled: true, clientId: "app", clientSecret: "secret", cardsEnabled: false };
  const calls: string[] = [];
  const gateway = new DingtalkGateway(config, async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname === "/gettoken") return Response.json({ errcode: 0, access_token: "token" });
    assert.equal(url.searchParams.get("access_token"), "token");
    if (url.pathname === "/topapi/v2/user/get") {
      assert.deepEqual(JSON.parse(String(init?.body)), { userid: "staff" });
      return Response.json({ errcode: 0, result: { unionid: "actor-union" } });
    }
    assert.equal(url.pathname, "/topapi/v2/user/list");
    assert.deepEqual(JSON.parse(String(init?.body)), { dept_id: 12, cursor: 4, size: 30 });
    return Response.json({ errcode: 0, result: {
      list: [{ userid: "u1", name: "员工", title: "研发", dept_id_list: [12], mobile: "13800000000", email: "employee@example.com" }],
      has_more: true,
      next_cursor: 5,
    } });
  });
  assert.equal(await gateway.resolveOperatorId("staff"), "actor-union");
  const result = await createDingtalkDirectoryTool(gateway).execute("1", { action: "list_members", departmentId: 12, cursor: 4 });
  assert.deepEqual(result.details, {
    members: [{ userId: "u1", name: "员工", title: "研发", departmentIds: [12] }],
    hasMore: true,
    nextCursor: 5,
  });
  assert.equal(calls.filter((path) => path === "/gettoken").length, 1);
});
