/** 分别适配钉钉电子表格的单元格区域和多维表的记录分页。 */
import type { MessageSource } from "../../channel.js";
import { rangeSize } from "../../../tools/sheets.js";
import { Type } from "typebox";
import { defineTool } from "../../../tools/tool.js";
import { createReader, type Gateway, id } from "./reader.js";

const sheetName = Type.String({ minLength: 1, maxLength: 200 });
const rangePattern = /^[A-Za-z]{1,3}[1-9][0-9]{0,6}(:[A-Za-z]{1,3}[1-9][0-9]{0,6})?$/;
const range = Type.String({ pattern: rangePattern.source });
const field = Type.String({ minLength: 1, maxLength: 200 });

/** 钉钉支持单格和矩形区域，最多读取一千格。 */
function validateRange(value: string): string {
  const address = value.toUpperCase();
  if (!rangePattern.test(address)) throw new Error("请输入 A1 格式的有限区域");
  const [first, last = first] = address.split(":");
  const { columns, rows } = rangeSize(first!, last);
  if (rows < 1 || columns < 1 || rows * columns > 1000) {
    throw new Error("请指定有效的单元格区域，每次最多读取 1000 个单元格");
  }
  return address;
}

/** 读取工作表列表或有限的 A1 区域。 */
export function createDingtalkSheetsTool(gateway: Gateway, source: () => MessageSource) {
  const read = createReader(gateway, source);
  return defineTool({
    name: "dingtalk_sheets",
    label: "钉钉在线表格",
    description: "只读访问钉钉在线表格。使用工作簿 ID 列出工作表，再根据工作表 ID 和 A1 区域读取单元格值。",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("list_sheets"), workbookId: id }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("read_range"), workbookId: id, sheetId: id, range }, { additionalProperties: false }),
    ]),
    /** 先校验单元格范围，再请求对应的工作表资源。 */
    async execute(_id, params) {
      if (params.action === "list_sheets") return read((api, operator) => api.sheets(operator, params.workbookId));
      const range = validateRange(params.range);
      return read((api, operator) => api.range(operator, params.workbookId, params.sheetId, range));
    },
  });
}

/** 按表和字段读取多维表结构及分页记录。 */
export function createDingtalkAiTableTool(gateway: Gateway, source: () => MessageSource) {
  const read = createReader(gateway, source);
  return defineTool({
    name: "dingtalk_ai_table",
    label: "钉钉 AI 表格",
    description: "只读访问钉钉 AI 表格（多维表格）。baseId 使用分享链接 /i/nodes/ 后的节点 ID，不能用内嵌页面的 docKey 或 dentryKey。按 Base ID 列出数据表，按数据表 ID 或名称读取字段、分页记录或单条记录。",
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
    /** 分别处理表结构、单条记录和分页查询。 */
    async execute(_id, params) {
      const { baseId } = params;
      if (params.action === "list_sheets") return read((api, operator) => api.tables(operator, baseId));
      const { sheet } = params;
      if (params.action === "list_fields") return read((api, operator) => api.fields(operator, baseId, sheet));
      if (params.action === "get_record") return read((api, operator) => api.record(operator, baseId, sheet, params.recordId));
      return read((api, operator) => api.records(operator, baseId, sheet, params.pageSize ?? 30, params.fields, params.nextToken));
    },
  });
}
