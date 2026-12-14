import { defineTool } from "../types.js";
import { toolResult } from "../result.js";
import { Type } from "typebox";
import { basename } from "node:path";
import type { FeishuGateway } from "../../feishu/client.js";
import { FeishuFiles, resolveFeishuResource, segment } from "../../feishu/resources.js";

const id = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
const text = Type.String({ minLength: 1, maxLength: 20_000 });
const path = Type.String({ minLength: 1, maxLength: 1000 });
const schema = Type.Union([
  Type.Object({ action: Type.Literal("resolve"), url: Type.String({ maxLength: 2000 }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("read_document"), documentId: id }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list_blocks"), documentId: id, pageToken: Type.Optional(id) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("create_document"), title: Type.String({ minLength: 1, maxLength: 200 }), folderToken: Type.Optional(id) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("append_text"), documentId: id, text }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("update_block_text"), documentId: id, blockId: id, text: Type.String({ minLength: 1, maxLength: 1000 }), revisionId: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("list_files"), folderToken: id, pageToken: Type.Optional(id) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("upload_file"), folderToken: id, path }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("download_file"), fileToken: id, path }, { additionalProperties: false }),
]);

/** 文档正文、Wiki 解析与云盘传输；正文写入仅涉及指定文本块。 */
export function feishuContentTool(
  gateway: Pick<FeishuGateway, "requestBot" | "uploadBotFile" | "downloadBotFile">,
  files: FeishuFiles,
) {
  return defineTool<typeof schema, unknown>({
    name: "feishu_content",
    label: "飞书文档与云盘",
    description: "机器人解析资源 URL（先 resolve，再使用真实 token 操作），读取 docx 正文/分页块（has_more=true 时还有后续数据），创建空文档、追加纯文本、更新指定文字块、列出云盘文件及上传下载普通文件。update_block_text 必须先 list_blocks，传真实 revisionId，修改会替换该块的全部行内文字及样式，禁止用于含图片、引用或其他行内组件的块。文件 path 仅接受 Workspace 内相对路径，下载不覆盖现有文件，上限20MB。",
    parameters: schema,
    execute: async (_call, p) => {
      if (p.action === "resolve") return toolResult(await resolveFeishuResource(gateway, p.url));
      if (p.action === "create_document") {
        return toolResult(await gateway.requestBot("POST", "/open-apis/docx/v1/documents", undefined, { title: p.title, folder_token: p.folderToken }));
      }
      if (p.action === "list_files") return toolResult(await gateway.requestBot("GET", "/open-apis/drive/v1/files", { folder_token: p.folderToken, page_size: 50, page_token: p.pageToken }));
      if (p.action === "upload_file") return toolResult(await gateway.uploadBotFile("drive", basename(p.path), await files.read(p.path), p.folderToken));
      if (p.action === "download_file") return toolResult(await files.write(p.path, await gateway.downloadBotFile(p.fileToken)));
      const root = `/open-apis/docx/v1/documents/${segment(p.documentId)}`;
      if (p.action === "read_document") return toolResult(await gateway.requestBot("GET", `${root}/raw_content`));
      if (p.action === "list_blocks") {
        const metadata = await gateway.requestBot<{ document: { revision_id: number } }>("GET", root);
        const revision = metadata.document.revision_id;
        const blocks = await gateway.requestBot<Record<string, unknown>>("GET", `${root}/blocks`, { page_size: 100, page_token: p.pageToken, document_revision_id: revision });
        return toolResult({ ...blocks, revision_id: revision });
      }
      if (p.action === "append_text") {
        const characters = Array.from(p.text);
        const children = [];
        for (let index = 0; index < characters.length; index += 1000) {
          children.push({ block_type: 2, text: { elements: [{ text_run: { content: characters.slice(index, index + 1000).join("") } }] } });
        }
        return toolResult(await gateway.requestBot("POST", `${root}/blocks/${segment(p.documentId)}/children`, { document_revision_id: -1 }, {
          children, index: -1,
        }));
      }
      const current = await gateway.requestBot<{ block: Record<string, unknown> }>("GET", `${root}/blocks/${segment(p.blockId)}`, { document_revision_id: p.revisionId });
      const body = current.block.text as { elements?: Array<Record<string, unknown>> } | undefined;
      if (current.block.block_type !== 2 || !body?.elements?.every((element) => "text_run" in element)) {
        throw new Error("仅支持修改普通文字段落，含引用、图片等组件的块不能替换");
      }
      return toolResult(await gateway.requestBot("PATCH", `${root}/blocks/${segment(p.blockId)}`, { document_revision_id: p.revisionId }, { update_text_elements: { elements: [{ text_run: { content: p.text } }] } }));
    },
  });
}
