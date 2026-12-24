/** 封装钉钉部门与员工查询，限制返回给模型的人员字段。 */
import { Type } from "typebox";
import type { DingtalkGateway } from "../client.js";
import { defineTool, toolResult } from "../../../tools/tool.js";

const deptId = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const userId = Type.String({ minLength: 1, maxLength: 128 });

/** 保留部门定位与层级所需字段。 */
function department(value: unknown) {
  const dept = value as Record<string, unknown>;
  return { departmentId: dept.dept_id, parentId: dept.parent_id, name: dept.name };
}

/** 仅返回人员识别和组织归属所需字段。 */
function employee(value: unknown) {
  const user = value as Record<string, unknown>;
  return { userId: user.userid, name: user.name, title: user.title, departmentIds: user.dept_id_list };
}

/** 按部门分页查询通讯录或读取指定成员。 */
export function createDingtalkDirectoryTool(gateway: Pick<DingtalkGateway, "requestDirectory">) {
  return defineTool({
    name: "dingtalk_directory",
    label: "钉钉通讯录",
    description: "按企业应用通讯录可见范围读取部门和员工。可从根部门 1 开始列出直接子部门，按游标读取指定部门的直属员工，或按员工 User ID 查询信息。仅返回办公所需的基本字段。",
    parameters: Type.Union([
      Type.Object({ action: Type.Literal("list_departments"), departmentId: Type.Optional(deptId) }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("get_department"), departmentId: deptId }, { additionalProperties: false }),
      Type.Object({
        action: Type.Literal("list_members"),
        departmentId: deptId,
        cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }, { additionalProperties: false }),
      Type.Object({ action: Type.Literal("get_member"), userId }, { additionalProperties: false }),
    ]),
    /** 按查询动作映射接口，过滤与本次查询无关的员工信息。 */
    async execute(_id, params) {
      switch (params.action) {
        case "list_departments": {
          const departments = await gateway.requestDirectory("/topapi/v2/department/listsub", { dept_id: params.departmentId ?? 1 });
          if (!Array.isArray(departments)) throw new Error("钉钉未返回部门列表");
          return toolResult({ departments: departments.map(department) });
        }
        case "get_department":
          return toolResult(department(await gateway.requestDirectory("/topapi/v2/department/get", { dept_id: params.departmentId })));
        case "list_members": {
          const result = await gateway.requestDirectory("/topapi/v2/user/list", {
            dept_id: params.departmentId, cursor: params.cursor ?? 0, size: params.pageSize ?? 30,
          }) as { list?: unknown[]; has_more?: boolean; next_cursor?: number };
          if (!Array.isArray(result.list)) throw new Error("钉钉未返回部门成员列表");
          return toolResult({ members: result.list.map(employee), hasMore: result.has_more, nextCursor: result.next_cursor });
        }
        case "get_member":
          return toolResult(employee(await gateway.requestDirectory("/topapi/v2/user/get", { userid: params.userId })));
      }
    },
  });
}
