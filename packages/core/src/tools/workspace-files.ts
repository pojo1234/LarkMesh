import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** 文件 Tool 仅接受 Workspace 内的相对路径，并校验符号链接的真实目标。 */
export class WorkspaceFiles {
  /** 限定工具可读写的工作区根目录。 */
  constructor(private readonly root: string, private readonly readOnly = false) {}

  /** 读取时检查真实目标，写入时检查父目录以防符号链接越界。 */
  private async path(input: string, writing = false) {
    if (!input || isAbsolute(input)) throw new Error("文件路径必须是 Workspace 内的相对路径");
    const root = await realpath(this.root);
    const target = resolve(root, input);
    const actual = writing ? resolve(await realpath(dirname(target)), basename(target)) : await realpath(target);
    const rel = relative(root, actual);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("文件路径超出 Workspace");
    return actual;
  }

  /** 只读取大小在限制内的非空普通文件。 */
  async read(input: string, maxBytes = 20 * 1024 * 1024) {
    const handle = await open(await this.path(input), "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > maxBytes) throw new Error(`必须是 1 到 ${maxBytes} 字节的普通文件`);
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  /** 用独占创建保存下载结果，不覆盖已有文件。 */
  async write(input: string, data: Buffer) {
    if (this.readOnly) throw new Error("工作区为只读，不能下载文件");
    const target = await this.path(input, true);
    const handle = await open(target, "wx", 0o600);
    try { await handle.writeFile(data); } finally { await handle.close(); }
    return { path: target, bytes: data.length };
  }
}
