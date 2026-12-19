import { Type } from "typebox";
import type { MemorySource } from "../../memory/store.js";
import { defineTool } from "../types.js";
import { createReader, type Gateway, id, segment } from "./reader.js";

const sheetName = Type.String({ minLength: 1, maxLength: 200 });
const range = Type.String({ pattern: "^[A-Za-z]{1,3}[1-9][0-9]{0,6}(:[A-Za-z]{1,3}[1-9][0-9]{0,6})?$" });
const field = Type.String({ minLength: 1, maxLength: 200 });
function validateRange(value: string): string {
  const address = value.toUpperCase();
  if (!/^[A-Z]{1,3}[1-9][0-9]{0,6}(:[A-Z]{1,3}[1-9][0-9]{0,6})?$/.test(address)) throw new Error("请输入 A1 格式的有限区域");
  const [first, last = first] = address.split(":");
  const coordinates = (cell: string) => {
    const [, column, row] = /^([A-Z]+)([0-9]+)$/.exec(cell)!;
    return [Array.from(column!).reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0), Number(row)] as const;
  };
  const [left, top] = coordinates(first!);
  const [right, bottom] = coordinates(last!);
  if (right < left || bottom < top || (right - left + 1) * (bottom - top + 1) > 1000) {
    throw new Error("请指定有效的单元格区域，每次最多读取 1000 个单元格");
  }
  return address;
}

export function createDingtalkSheetsTool(gateway: Gateway, source: () => MemorySource) {
  const read = createReader(gateway, source);
  return defineTool({
    name: "dingtalk_sheets",
    label: "钉钉在线表格",
    description: "只读访问钉钉在线表格。使用工作簿 ID 列出工作表，再根据工作表 ID 和 A1 区域读取单元格值。",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("list_sheets"), workbookId: id }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("read_range"), workbookId: id, sheetId: id, range }, { additionalProperties: false }),
    ]),
    async execute(_id, params) {
      const sheets = `/v1.0/doc/workbooks/${segment(params.workbookId)}/sheets`;
      if (params.action === "list_sheets") return read(sheets);
      return read(`${sheets}/${segment(params.sheetId)}/ranges/${segment(validateRange(params.range))}`);
    },
  });
}

export function createDingtalkAiTableTool(gateway: Gateway, source: () => MemorySource) {
  const read = createReader(gateway, source);
  return defineTool({
    name: "dingtalk_ai_table",
    label: "钉钉 AI 表格",
    description: "只读访问钉钉 AI 表格（多维表格）。按 Base ID 列出数据表，按数据表 ID 或名称读取字段、分页记录或单条记录。",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("list_sheets"), baseId: id }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("list_fields"), baseId: id, sheet: sheetName }, { additionalProperties: false }),
      Type.Object({
        action: Type.Literal("list_records"), baseId: id, sheet: sheetName,
        fields: Type.Optional(Type.Array(field, { maxItems: 50 })),
        nextToken: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("get_record"), baseId: id, sheet: sheetName, recordId: id }, { additionalProperties: false }),
    ]),
    async execute(_id, params) {
      const sheets = `/v1.0/notable/bases/${segment(params.baseId)}/sheets`;
      if (params.action === "list_sheets") return read(sheets);
      const sheet = `${sheets}/${segment(params.sheet)}`;
      if (params.action === "list_fields") return read(`${sheet}/fields`);
      if (params.action === "get_record") return read(`${sheet}/records/${segment(params.recordId)}`);
      return read(`${sheet}/records/list`, {
        maxResults: params.pageSize ?? 30,
        fieldIdOrNames: params.fields,
        nextToken: params.nextToken,
      }, "POST");
    },
  });
}
