import { defineTool } from "../types.js";
import { toolResult } from "../result.js";
import { Type } from "typebox";
import type { FeishuGateway } from "../../feishu/client.js";
import { resolveFeishuResource, segment } from "../../feishu/resources.js";

const id = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
const pagination = { pageToken: Type.Optional(id), pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) };
const table = { appToken: id, tableId: id };
const fields = Type.Record(Type.String({ minLength: 1, maxLength: 200 }), Type.Unknown());
const schema = Type.Union([
  Type.Object({ action: Type.Literal("resolve"), url: Type.String({ maxLength: 2000 }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list_tables"), appToken: id, ...pagination }, { additionalProperties: false }),
  Type.Object({ action: Type.Union([Type.Literal("list_fields"), Type.Literal("list_views")]), ...table, ...pagination }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("get_view"), ...table, viewId: id }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("query_records"), ...table, ...pagination,
    viewId: Type.Optional(id),
    fieldNames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 100 })),
    filter: Type.Optional(Type.Object({
      conjunction: Type.Union([Type.Literal("and"), Type.Literal("or")]),
      conditions: Type.Array(Type.Object({
        field_name: Type.String({ minLength: 1, maxLength: 200 }),
        operator: Type.Union(["is", "isNot", "contains", "doesNotContain", "isEmpty", "isNotEmpty", "isGreater", "isGreaterEqual", "isLess", "isLessEqual"].map((op) => Type.Literal(op))),
        value: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 100 })),
      }, { additionalProperties: false }), { minItems: 1, maxItems: 50 }),
    }, { additionalProperties: false })),
    sort: Type.Optional(Type.Array(Type.Object({ field_name: Type.String(), desc: Type.Boolean() }, { additionalProperties: false }), { maxItems: 10 })),
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("get_record"), ...table, recordId: id }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("create_record"), ...table, fields }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("update_record"), ...table, recordId: id, fields }, { additionalProperties: false }),
]);

/** Base 结构和记录操作，使用官方 OpenAPI 的字段值与筛选协议。 */
export function feishuBaseTool(gateway: Pick<FeishuGateway, "requestBot">) {
  return defineTool<typeof schema, unknown>({
    name: "feishu_base",
    label: "飞书多维表格",
    description: "机器人解析 Base/Wiki 链接，列出表、字段、视图，查询或增改记录。先读取真实字段结构。filter 使用官方 conjunction/conditions 协议，日期写入用毫秒时间戳。viewId 不可与 filter/sort 合用；需要视图范围时先读取 get_view，再明确查询条件。必须处理 has_more/page_token，未读完不能声称全量。仅在用户明确要求时写入。",
    parameters: schema,
    execute: async (_call, p) => {
      if (p.action === "resolve") {
        const result = await resolveFeishuResource(gateway, p.url);
        if (result.type !== "bitable") throw new Error(`链接是 ${result.type}，不是多维表格`);
        return toolResult({ ...result, appToken: result.token });
      }
      const root = `/open-apis/bitable/v1/apps/${segment(p.appToken)}/tables`;
      if (p.action === "list_tables") return toolResult(await gateway.requestBot("GET", root, { page_size: p.pageSize ?? 50, page_token: p.pageToken }));
      const base = `${root}/${segment(p.tableId)}`;
      if (p.action === "list_fields" || p.action === "list_views") {
        return toolResult(await gateway.requestBot("GET", `${base}/${p.action === "list_fields" ? "fields" : "views"}`, { page_size: p.pageSize ?? 50, page_token: p.pageToken }));
      }
      if (p.action === "get_view") return toolResult(await gateway.requestBot("GET", `${base}/views/${segment(p.viewId)}`));
      if (p.action === "get_record") return toolResult(await gateway.requestBot("GET", `${base}/records/${segment(p.recordId)}`, { user_id_type: "open_id" }));
      if (p.action === "query_records") {
        if (p.viewId && (p.filter || p.sort?.length)) throw new Error("viewId 与 filter/sort 不能同时使用：飞书会忽略视图范围，请先读取视图并明确查询条件");
        return toolResult(await gateway.requestBot("POST", `${base}/records/search`, {
          page_size: p.pageSize ?? 50, page_token: p.pageToken, user_id_type: "open_id",
        }, { view_id: p.viewId, field_names: p.fieldNames, filter: p.filter, sort: p.sort }));
      }
      if (p.action !== "create_record" && p.action !== "update_record") throw new Error("不支持的 Base 操作");
      if (!Object.keys(p.fields).length) throw new Error("写入字段不能为空");
      return toolResult(await gateway.requestBot(
        p.action === "create_record" ? "POST" : "PUT",
        `${base}/records${p.action === "update_record" ? `/${segment(p.recordId)}` : ""}`,
        { user_id_type: "open_id" }, { fields: p.fields },
      ));
    },
  });
}
