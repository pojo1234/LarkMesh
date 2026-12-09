import { defineTool } from "../types.js";
import { toolResult } from "../result.js";
import { Type } from "typebox";
import type { FeishuGateway } from "../../feishu/client.js";
import { segment } from "../../feishu/resources.js";

const token = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
const range = Type.String({ minLength: 1, maxLength: 200, description: "真实 sheet_id 加 A1 区域，例如 sheet123!A1:D20" });
const schema = Type.Union([
  Type.Object({ action: Type.Literal("list_sheets"), spreadsheetToken: token }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("read_range"), spreadsheetToken: token, range }, { additionalProperties: false }),
  Type.Object({
    action: Type.Literal("write_range"), spreadsheetToken: token, range,
    values: Type.Array(Type.Array(Type.Union([Type.String({ maxLength: 5000 }), Type.Number(), Type.Boolean(), Type.Null()]), { minItems: 1, maxItems: 100 }), { minItems: 1, maxItems: 100 }),
  }, { additionalProperties: false }),
]);

/** 电子表格使用 A1 区域，避免与 Base 的字段/记录协议混用。 */
export function feishuSheetsTool(gateway: Pick<FeishuGateway, "requestBot">) {
  return defineTool<typeof schema, unknown>({
    name: "feishu_sheets",
    label: "飞书电子表格",
    description: "机器人列出工作表、读取指定单元格区域、写入二维单元格值。先 list_sheets 获取真实 sheet_id；range 为 sheet_id!A1:D20，单次最多10000格。写入前先读取目标区域，只在用户明确要求时覆盖，字符串以=开头可能被解释为公式。Wiki 链接先用 feishu_content resolve。",
    parameters: schema,
    execute: async (_call, p) => {
      const root = `/open-apis/sheets/v2/spreadsheets/${segment(p.spreadsheetToken)}`;
      if (p.action === "list_sheets") return toolResult(await gateway.requestBot("GET", `/open-apis/sheets/v3/spreadsheets/${segment(p.spreadsheetToken)}/sheets/query`));
      const match = p.range.match(/^[A-Za-z0-9_-]+!([A-Z]+)([1-9][0-9]*):([A-Z]+)([1-9][0-9]*)$/);
      if (!match) throw new Error("range 必须使用 sheet_id!A1:D20 格式");
      const column = (letters: string) => Array.from(letters).reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
      const rows = Number(match[4]) - Number(match[2]) + 1;
      const columns = column(match[3]!) - column(match[1]!) + 1;
      if (rows < 1 || columns < 1 || rows * columns > 10_000) throw new Error("区域无效或超过10000格限制");
      if (p.action === "read_range") return toolResult(await gateway.requestBot("GET", `${root}/values/${encodeURIComponent(p.range)}`));
      if (p.values.length !== rows || p.values.some((row) => row.length !== columns)) throw new Error("二维 values 大小必须与 range 完全一致");
      return toolResult(await gateway.requestBot("PUT", `${root}/values`, undefined, { valueRange: { range: p.range, values: p.values } }));
    },
  });
}
