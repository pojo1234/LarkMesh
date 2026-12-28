import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { WorkspaceFiles } from "../packages/core/src/tools/workspace-files.js";
import { resolveFeishuResource } from "../packages/core/src/channels/feishu/resources.js";
import type { FeishuGateway } from "../packages/core/src/channels/feishu/client.js";
import { feishuBaseTool } from "../packages/core/src/channels/feishu/tools/base.js";
import { feishuContentTool } from "../packages/core/src/channels/feishu/tools/content.js";
import { feishuSheetsTool } from "../packages/core/src/channels/feishu/tools/sheets.js";

test("resolves Wiki to the canonical object while preserving the selected table and view", async () => {
  const gateway = {
    async requestBot(method: string, path: string, params: unknown) {
      assert.equal(method, "GET");
      assert.equal(path, "/open-apis/wiki/v2/spaces/get_node");
      assert.deepEqual(params, { token: "wik_test" });
      return { node: { obj_type: "bitable", obj_token: "base_token", title: "需求表" } };
    },
  } as unknown as Pick<FeishuGateway, "requestBot">;
  assert.deepEqual(await resolveFeishuResource(gateway, "https://qima.feishu.cn/wiki/wik_test?table=tbl1&view=vew1"), {
    type: "bitable", token: "base_token", title: "需求表", tableId: "tbl1", viewId: "vew1",
  });
  await assert.rejects(resolveFeishuResource(gateway, "https://example.com/not-an-api/token"), /不支持/);
});

test("queries Base remotely and preserves pagination without ignoring a view filter", async () => {
  const calls: unknown[] = [];
  const gateway = {
    async requestBot(...args: unknown[]) {
      calls.push(args);
      return { items: [{ record_id: "rec1" }], has_more: true, page_token: "next" };
    },
  } as unknown as Pick<FeishuGateway, "requestBot">;
  const tool = feishuBaseTool(gateway);
  const filter = { conjunction: "and", conditions: [{ field_name: "状态", operator: "isNot", value: ["已完成"] }] };
  const result = await (tool.execute as any)("call", { action: "query_records", appToken: "app1", tableId: "tbl1", filter, pageToken: "previous" });
  assert.equal(result.details.has_more, true);
  assert.deepEqual(calls[0], ["POST", "/open-apis/bitable/v1/apps/app1/tables/tbl1/records/search", {
    page_size: 50, page_token: "previous", user_id_type: "open_id",
  }, { view_id: undefined, field_names: undefined, filter, sort: undefined }]);
  await assert.rejects((tool.execute as any)("call", { action: "query_records", appToken: "app1", tableId: "tbl1", viewId: "vew1", filter }), /忽略视图/);
  assert.equal(calls.length, 1);
});

test("file transfer rejects traversal, symbolic-link escapes and existing download targets", async () => {
  const temp = await mkdtemp(join(tmpdir(), "larkmesh-files-"));
  try {
    const root = join(temp, "workspace");
    await mkdir(root);
    await writeFile(join(temp, "outside"), "private");
    await symlink(join(temp, "outside"), join(root, "link"));
    const files = new WorkspaceFiles(root);
    await assert.rejects(files.read("../outside"), /超出 Workspace/);
    await assert.rejects(files.read("link"), /超出 Workspace/);
    await assert.rejects(files.write("../outside", Buffer.from("x")), /超出 Workspace/);
    await files.write("result.txt", Buffer.from("result"));
    assert.equal((await files.read("result.txt")).toString(), "result");
    await assert.rejects(files.write("result.txt", Buffer.from("replacement")), { code: "EEXIST" });
    await assert.rejects(files.read("result.txt", 1), /普通文件/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("document edits reject rich inline components and append long text in bounded blocks", async () => {
  const calls: Array<{ method: string; path: string; data: any }> = [];
  const gateway = {
    async requestBot(method: string, path: string, _params: unknown, data: unknown) {
      calls.push({ method, path, data });
      return method === "GET" ? { block: { block_type: 2, text: { elements: [{ mention_user: { user_id: "ou1" } }] } } } : { children: [] };
    },
  } as unknown as FeishuGateway;
  const tool = feishuContentTool(gateway, new WorkspaceFiles("unused"));
  await assert.rejects((tool.execute as any)("call", { action: "update_block_text", documentId: "doc1", blockId: "blk1", revisionId: 2, text: "new" }), /组件/);
  assert.equal(calls.length, 1);
  await (tool.execute as any)("call", { action: "append_text", documentId: "doc1", text: "中".repeat(2001) });
  const children = calls[1]!.data.children;
  assert.equal(children.length, 3);
  assert.equal(children.map((child: any) => child.text.elements[0].text_run.content).join(""), "中".repeat(2001));
});

test("sheet writes require matching dimensions and reject oversized reads", async () => {
  const calls: unknown[] = [];
  const gateway = { async requestBot(...args: unknown[]) { calls.push(args); return { updatedCells: 2 }; } } as unknown as FeishuGateway;
  const tool = feishuSheetsTool(gateway);
  await assert.rejects((tool.execute as any)("call", { action: "write_range", spreadsheetToken: "sheet1", range: "tab1!A1:B1", values: [["one"]] }), /大小/);
  await assert.rejects((tool.execute as any)("call", { action: "read_range", spreadsheetToken: "sheet1", range: "tab1!A1:Z1000" }), /10000/);
  assert.equal(calls.length, 0);
  await (tool.execute as any)("call", { action: "write_range", spreadsheetToken: "sheet1", range: "tab1!A1:B1", values: [["one", 2]] });
  assert.deepEqual(calls[0], ["PUT", "/open-apis/sheets/v2/spreadsheets/sheet1/values", undefined, { valueRange: { range: "tab1!A1:B1", values: [["one", 2]] } }]);
});
