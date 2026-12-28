/** 模型可调用的附件工具，限制工作区文件回传和当前会话 PDF 读取。 */
import { basename, sep } from "node:path";
import { Type } from "typebox";
import { defineTool, toolResult } from "./tool.js";
import { WorkspaceFiles } from "./workspace-files.js";

/** 将工作区文件发送回本轮来源会话。 */
export function createSendAttachmentTool(
  files: { read(path: string, maxBytes?: number): Promise<Buffer> },
  send: (kind: "file" | "image", name: string, data: Buffer) => Promise<unknown>,
) {
  return defineTool({
    name: "send_attachment",
    label: "发送会话附件",
    description: "把工作区生成的文件或图片发送到当前会话。path 必须是工作区内相对路径，例如 report.csv。每份文件只调用一次。",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, maxLength: 1000 }),
      kind: Type.Union([Type.Literal("file"), Type.Literal("image")]),
    }),
    /** 限制回传文件大小，发送时只暴露文件名。 */
    async execute(_id, { path, kind }) {
      const data = await files.read(path, 10 * 1024 * 1024);
      return toolResult(await send(kind, basename(path), data));
    },
  });
}

/** 仅允许读取当前会话下载目录中的 PDF，实际模型调用由运行时提供。 */
export function createReadPdfTool(root: string, analyze?: (data: Buffer, question: string) => Promise<string>) {
  const inbox = new WorkspaceFiles(root);
  return defineTool({
    name: "read_pdf",
    label: "读取 PDF",
    description: "读取当前会话已下载的 PDF。提供附件完整路径和需要查找的问题。",
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      question: Type.String({ maxLength: 4000 }),
    }),
    /** 先判断模型能力，再校验当前会话的附件路径。 */
    execute: async (_id, { path, question }) => {
      if (!analyze) return toolResult("当前模型不支持 PDF 输入");
      if (!/\.pdf$/i.test(path) || !path.startsWith(root + sep)) throw new Error("请选择当前会话的 PDF 附件");
      const data = await inbox.read(path.slice(root.length + 1));
      return toolResult(await analyze(data, question));
    },
  });
}
