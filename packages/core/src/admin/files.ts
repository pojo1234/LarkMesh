import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { ConfigError } from "../config.js";
import { noLink } from "../workspace.js";

const safePart = (part: string) =>
  !!part && !/^[.]|[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part);
type Item = { path: string; dir: boolean; size: number; modified: number };

export class WorkspaceBrowser {
  constructor(
    private root: string,
    private readonlyMode: boolean,
  ) {}

  private async resolve(path: string) {
    if (path.length > 4096) throw new ConfigError("文件路径过长");
    let target = this.root;
    if (!(await noLink(target))?.isDirectory()) throw new ConfigError("工作区不可用");
    for (const part of path ? path.split("/") : []) {
      if (!safePart(part)) throw new ConfigError("文件路径无效");
      target = join(target, part);
      if (!(await noLink(target))) throw new ConfigError("文件已移动或删除");
    }
    return target;
  }

  async list(path: string, query = "", recent = false) {
    const entries: Item[] = [];
    let budget = 5000;
    const walk = async (dir: string, prefix: string, depth: number) => {
      for (const name of await readdir(dir)) {
        if (--budget < 0) break;
        if (!safePart(name) || name === "node_modules") continue;
        const file = join(dir, name);
        const info = await noLink(file).catch(() => undefined);
        if (!info || !(info.isDirectory() || info.isFile())) continue;
        const relative = prefix ? prefix + "/" + name : name;
        if ((!recent || info.isFile()) && name.toLowerCase().includes(query.toLowerCase())) {
          entries.push({ path: relative, dir: info.isDirectory(), size: info.size, modified: info.mtimeMs });
        }
        if ((query || recent) && depth < 12 && info.isDirectory()) await walk(file, relative, depth + 1);
      }
    };
    await walk(await this.resolve(path), path, 0);
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || b.modified - a.modified);
    return {
      entries: entries.slice(0, recent ? 6 : 500),
      truncated: budget < 0 || entries.length > 500,
      readonly: this.readonlyMode,
    };
  }

  async download(path: string) {
    const file = await this.resolve(path);
    const info = await noLink(file);
    if (!info?.isFile() || info.size > 20 * 1024 ** 2) throw new ConfigError("只支持 20 MB 以内的普通文件");
    return { name: basename(file), data: (await readFile(file)).toString("base64") };
  }

  async upload(path: string, name: string, data: string) {
    if (
      this.readonlyMode ||
      !safePart(name) ||
      /^(skills|memory)(\/|$)/i.test(path) ||
      /^memory\.md$|^skill\.md$/i.test(name)
    ) {
      throw new ConfigError("请检查权限或通过记忆、技能管理修改");
    }
    const dir = await this.resolve(path);
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > 10 * 1024 ** 2 || bytes.toString("base64") !== data)
      throw new ConfigError("文件无效或超过 10 MB");
    await writeFile(join(dir, name), bytes, { flag: "wx", mode: 0o600 }).catch(() => {
      throw new ConfigError("同名文件已存在或目录不可写");
    });
  }
}
