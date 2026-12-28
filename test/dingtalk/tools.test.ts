import { mockDingtalkSdk } from "./sdk.js";
import { DingtalkOpenApi } from "../../packages/core/src/channels/dingtalk/openapi.js";
import { createDingtalkContentTool } from "../../packages/core/src/channels/dingtalk/tools/content.js";
import assert from "node:assert/strict";
import test from "node:test";
import { DingtalkGateway } from "../../packages/core/src/channels/dingtalk/client.js";
import { createDingtalkDirectoryTool } from "../../packages/core/src/channels/dingtalk/tools/directory.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "../../packages/core/src/channels/dingtalk/tools/tables.js";

const source = () => ({
  platform: "dingtalk" as const, senderOpenId: "staff", messageId: "msg", chatId: "cid", chatType: "group", scope: "scope",
});

test("钉钉表格使用发起人 Union ID、限定区域，并保留多维表分页参数", async (t) => {
  const requests: Array<{ path: string; data: unknown; method: string | undefined; query: unknown }> = [];
  mockDingtalkSdk(t, async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path.endsWith("/accessToken")) return Response.json({ accessToken: "token" });
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, data, method: init?.method, query: Object.fromEntries(url.searchParams) });
    return Response.json(path.endsWith("/list") ? { records: [], hasMore: true, nextToken: "next" } : { values: [["研发"]] });
  });
  const gateway = {
    api: new DingtalkOpenApi("app", "secret"),
    async resolveOperatorId(staffId: string) {
      assert.equal(staffId, "staff");
      return "actor-union";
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

test("钉钉通讯录保留分页并过滤手机号等字段", async (t) => {
  const transport = mockDingtalkSdk(t, async () => Response.json({ accessToken: "token" }));
  const config = { enabled: true, clientId: "app", clientSecret: "secret", cardsEnabled: false };
  const calls: string[] = [];
  const gateway = new DingtalkGateway(config, async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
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
  assert.equal(transport.mock.callCount(), 1);
  assert.deepEqual(calls, ["/topapi/v2/user/get", "/topapi/v2/user/list"]);
});

test("文档正文权限与发起人身份错误分别诊断，错误不泄露原始响应", async (t) => {
  mockDingtalkSdk(t, async (input) => String(input).endsWith("/accessToken") ? Response.json({ accessToken: "token" }) : Response.json({
    code: "Forbidden.AccessDenied.AccessTokenPermissionDenied", message: "internal", requestid: "req-123",
  }, { status: 403 }));
  const api = new DingtalkOpenApi("app", "secret");
  await assert.rejects(api.blocks("actor", "doc"), (error: Error) => {
    assert.match(error.message, /req-123.*Storage.File.Read/);
    assert.match(error.message, /文档正文块.*403.*文档读取权限/);
    assert.doesNotMatch(error.message, /internal|Union ID/);
    return true;
  });
});

test("SDK 按发起人查询文档块、工作表和多维表，路径编码一次，保留记录中的自定义字段", async (t) => {
  const paths: string[] = [];
  const values = [
    { result: { data: [{ blockType: "paragraph", text: "正文" }] }, success: true },
    { value: [{ id: "s1", name: "Sheet1" }] },
    { value: [{ id: "t1", name: "项目" }] },
    { value: [{ id: "f1", name: "数量" }] },
    { id: "r1", fields: { 数量: 12, 是否完成: false } },
  ];
  mockDingtalkSdk(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/accessToken")) return Response.json({ accessToken: "token" });
    url.searchParams.sort();
    paths.push(`${init?.method} ${url.pathname}?${url.searchParams}`);
    return Response.json(values[paths.length - 1]);
  });
  const gateway = { api: new DingtalkOpenApi("app", "secret"), resolveOperatorId: async () => "actor" };
  const content = createDingtalkContentTool(gateway, source);
  const workbook = createDingtalkSheetsTool(gateway, source);
  const tables = createDingtalkAiTableTool(gateway, source);
  const results = [
    await content.execute("1", { action: "list_blocks", docKey: "doc", startIndex: 0, endIndex: 3 }),
    await workbook.execute("2", { action: "list_sheets", workbookId: "book" }),
    await tables.execute("3", { action: "list_sheets", baseId: "base" }),
    await tables.execute("4", { action: "list_fields", baseId: "base", sheet: "项目 #1" }),
    await tables.execute("5", { action: "get_record", baseId: "base", sheet: "t1", recordId: "r1" }),
  ];
  await assert.rejects(tables.execute("6", { action: "list_fields", baseId: "base", sheet: "../other" }), /路径参数无效/);
  assert.deepEqual(results.map(r => r.details), values);
  assert.deepEqual(paths, [
    "GET /v1.0/doc/suites/documents/doc/blocks?endIndex=3&operatorId=actor&startIndex=0",
    "GET /v1.0/doc/workbooks/book/sheets?operatorId=actor",
    "GET /v1.0/notable/bases/base/sheets?operatorId=actor",
    `GET /v1.0/notable/bases/base/sheets/${encodeURIComponent("项目 #1")}/fields?operatorId=actor`,
    "GET /v1.0/notable/bases/base/sheets/t1/records/r1?operatorId=actor",
  ]);
});
