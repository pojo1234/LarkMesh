import { unzipSync } from "fflate";
import { join } from "node:path";
import { mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { ConfigError } from "../config.js";
import { atomicWrite, readText, stableId } from "../storage.js";
import { describeSkill, invalidSkill, recommendedSkill, SkillMarket, validSkillName } from "./market.js";

function repository(url: string) {
  const id = url
    .trim()
    .match(/^https:\/\/github\.com\/([a-z0-9][\w-]*\/[\w.-]+)\/?$/i)?.[1]
    ?.replace(/\.git$/, "");
  if (!id || /\/\.*$/.test(id)) throw new ConfigError("请填写公开 GitHub 仓库的主页地址");
  return id;
}

/** 不将压缩包路径写入磁盘。只接受一个指令文件，不安装仓库脚本。 */
function archive(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > 10_000_000) throw invalidSkill();
  let count = 0;
  try {
    const files = unzipSync(bytes, {
      filter: (f) => {
        if (!/(^|\/)SKILL\.md$/.test(f.name) || f.name.includes("__MACOSX")) return false;
        if (++count > 1 || f.originalSize > 262144) throw invalidSkill();
        return true;
      },
    });
    if (count !== 1) throw invalidSkill();
    return Buffer.from(Object.values(files)[0]!).toString();
  } catch {
    throw invalidSkill();
  }
}

async function download(github: string) {
  const repo = repository(github);
  const chunks: Uint8Array[] = [];
  try {
    const res = await fetch("https://codeload.github.com/" + repo + "/zip/HEAD", {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new ConfigError("无法访问 GitHub 仓库，请确认仓库存在且公开");
    }
    let size = 0;
    for await (const chunk of res.body) {
      if ((size += chunk.length) > 10_000_000) throw new ConfigError("仓库压缩包超过 10 MB，请手动上传 SKILL.md");
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("下载 GitHub 仓库失败，请检查网络或改为上传文件");
  }
  return archive(Buffer.concat(chunks));
}

type Origin = { github?: string; market?: string; base?: string };
type Provenance = { current: Origin; previous?: Origin };
interface Install {
  name?: string;
  content?: string;
  zip?: string;
  github?: string;
  market?: string;
  rollback?: boolean;
  /** 预览的上游版本与本地版本分别校验，防止覆盖并发编辑。 */
  expected?: string;
  revision?: string;
}

export class SkillLibrary {
  readonly directory: string;
  readonly market: SkillMarket;
  constructor(private root: string) {
    this.directory = join(root, "skills");
    this.market = new SkillMarket(async (name) => {
      const content = await readText(this.file(name));
      if (!content) throw new ConfigError("技能不存在，请刷新");
      return { content, ...(await this.provenance(name)).current };
    }, download);
  }

  private file(name: string) {
    return join(this.directory, name, "SKILL.md");
  }
  private manifest(name: string) {
    return join(this.root, "skill-sources", name + ".json");
  }
  private async provenance(name: string): Promise<Provenance> {
    const data = await readText(this.manifest(name));
    return data ? JSON.parse(data) : { current: {} };
  }

  async list() {
    await mkdir(this.directory, { recursive: true });
    const dirs = await readdir(this.directory, { withFileTypes: true });
    return Promise.all(
      dirs
        .filter((entry) => entry.isDirectory() && validSkillName(entry.name))
        .map(async ({ name }) => {
          const [content, versionFile, { current }] = await Promise.all([
            readText(this.file(name)),
            readText(join(this.root, "versions", name)),
            this.provenance(name),
          ]);
          let meta;
          // 兼容旧版和手工编辑中的文件，单个格式错误不阻止后台启动与修复。
          if (content) {
            try {
              meta = describeSkill(content);
            } catch {
              meta = { revision: stableId(content), version: "格式待检查", description: "" };
            }
          }
          return {
            name,
            content,
            rollback: !!versionFile,
            ...current,
            revision: meta?.revision,
            version: meta?.version,
            description: meta?.description,
            modified: !!current.base && current.base !== meta?.revision,
            source: current.market
              ? "官方推荐"
              : current.github
                ? "GitHub · " + repository(current.github)
                : "本地导入",
          };
        }),
    );
  }

  async remove(name: string) {
    if (!validSkillName(name)) throw invalidSkill();
    await rm(this.file(name));
    await rm(join(this.root, "versions", name), { force: true });
    await rm(this.manifest(name), { force: true });
    await rmdir(join(this.directory, name));
  }

  async install(input: Install, reserved: string[]) {
    const id = input.name;
    if (id && !validSkillName(id)) throw invalidSkill();
    const { market, github } = input;
    let content: string;
    if (input.rollback && id) {
      const backup = await readText(join(this.root, "versions", id));
      if (!backup) throw new ConfigError("没有可回滚的版本");
      content = backup;
    } else if (market) content = recommendedSkill(market).content;
    else if (github) content = await download(github);
    else content = input.content || archive(Buffer.from(input.zip ?? "", "base64"));
    const { name, revision } = describeSkill(content);
    if (id && name !== id) throw new ConfigError("技能名称不能修改");
    if (input.expected && input.expected !== revision) throw new ConfigError("来源已发生变更，请重新检查后安装");
    const path = this.file(name);
    const old = await readText(path);
    if (reserved.includes(name) || (old && !id)) throw new ConfigError("同名技能已存在，请在原技能中更新");
    if (id && !old) throw new ConfigError("原技能已移除，请重新导入");
    if (input.revision && (!old || input.revision !== stableId(old)))
      throw new ConfigError("本地版本已变更，请刷新后重试");
    const history = await this.provenance(name);
    // 仅允许服务端从受信任的内置清单或实际 GitHub 请求写入来源，不信任指令文件自报的来源。
    let current: Origin = old ? history.current : {};
    if (input.rollback) current = history.previous ?? {};
    else if (market) current = { market, base: revision };
    else if (github) current = { github: "https://github.com/" + repository(github), base: revision };
    const changed = old && old !== content;
    if (changed) await atomicWrite(join(this.root, "versions", name), old);
    await atomicWrite(path, content);
    await atomicWrite(
      this.manifest(name),
      JSON.stringify({ current, previous: changed ? history.current : history.previous }),
    );
    return name;
  }
}
