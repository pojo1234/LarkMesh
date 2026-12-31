import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { zipSync } from "fflate";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { SkillLibrary } from "../packages/core/src/admin/skills.js";

async function inLibrary(run: (library: SkillLibrary, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "dofinch-market-"));
  try {
    await run(new SkillLibrary(root), root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("离线推荐技能可以安装、编辑、检查来源、回滚和卸载，不能覆盖项目技能", async () => {
  await inLibrary(async (library, root) => {
    const items = await library.market.request({});
    assert.ok(Array.isArray(items) && items.length >= 4);
    const skill = items[0]!;
    await assert.rejects(library.install({ market: skill.name }, [skill.name]), /同名/);
    for (const candidate of items) {
      await library.install({ market: candidate.name, expected: candidate.revision }, []);
    }
    const active = loadSkills({ cwd: root, agentDir: root, skillPaths: [library.directory], includeDefaults: false });
    assert.deepEqual(active.skills.map((s) => s.name).sort(), items.map((s) => s.name).sort());
    assert.equal(active.diagnostics.length, 0);
    await assert.rejects(library.install({ market: skill.name }, []), /同名/);
    await library.install({ name: skill.name, content: skill.content + "新增本地说明", revision: skill.revision }, []);
    const updated = (await library.list()).find((s) => s.name === skill.name)!;
    assert.equal(updated.modified, true);
    assert.equal(updated.source, "官方推荐");
    assert.equal(updated.rollback, true);
    const upstream = await library.market.request({ action: "check", name: skill.name });
    assert.ok(!Array.isArray(upstream));
    assert.equal(upstream.content, skill.content);
    await assert.rejects(
      library.install({ name: skill.name, market: skill.name, revision: skill.revision }, []),
      /本地版本/,
    );
    await library.install({ name: skill.name, rollback: true }, []);
    assert.equal((await library.list()).find((s) => s.name === skill.name)!.modified, false);
    await library.remove(skill.name);
    assert.equal((await library.list()).length, items.length - 1);
    await assert.rejects(library.market.request({ action: "dependencies", name: skill.name }), /不存在/);
  });
});

test("社区仓库更新按预览内容校验，保留来源与上一版，仅读取 SKILL.md", async (t) => {
  const github = "https://github.com/example/community-skill";
  const name = "community-skill";
  let version = "1.0";
  const text = () =>
    [
      "---",
      "name: " + name,
      "description: 版本预览",
      "metadata:",
      '  version: "' + version + '"',
      "  openclaw:",
      "    requires:",
      "      bins: [node, missing-cli-for-dofinch-test]",
      "---",
      "社区指令",
    ].join("\n");
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://codeload.github.com/example/community-skill/zip/HEAD");
    return new Response(
      new Uint8Array(zipSync({ "repo/SKILL.md": Buffer.from(text()), "repo/install.sh": Buffer.from("do not run") })),
    );
  });
  await inLibrary(async (library, root) => {
    const preview = await library.market.request({ action: "preview", github });
    assert.ok(!Array.isArray(preview));
    assert.deepEqual(preview.missing, ["missing-cli-for-dofinch-test"]);
    await library.install({ github, expected: preview.revision }, []);
    assert.deepEqual(await readdir(join(library.directory, name)), ["SKILL.md"]);
    const persisted = new SkillLibrary(root);
    const active = (await persisted.list())[0]!;
    assert.equal(active.github, github);
    assert.equal(active.version, "1.0");
    version = "2.0";
    const change = await persisted.market.request({ action: "check", name });
    assert.ok(!Array.isArray(change));
    assert.equal(change.version, "2.0");
    version = "3.0";
    await assert.rejects(library.install({ name, github, expected: change.revision }, []), /来源已发生变更/);
    assert.equal((await library.list())[0]!.version, "1.0");
    version = "2.0";
    await library.install({ name, github, expected: change.revision, revision: active.revision }, []);
    assert.equal((await library.list())[0]!.version, "2.0");
    await library.install({ name, rollback: true }, []);
    const restored = (await library.list())[0]!;
    assert.equal(restored.version, "1.0");
    assert.equal(restored.modified, false);
    assert.equal(restored.github, github);
  });
});

test("禁止任意 URL、伪造官方来源及注入路径，继续支持本地 ZIP", async () => {
  await inLibrary(async (library) => {
    for (const github of [
      "http://localhost/repo",
      "https://github.com/owner/..",
      "https://github.com/org/repo/pulls",
    ]) {
      await assert.rejects(library.market.request({ action: "preview", github }), /GitHub/);
    }
    await assert.rejects(library.market.request({ action: "dependencies", name: "../a" }));
    await assert.rejects(library.install({ market: "nonexistent", content: "arbitrary" }, []), /推荐技能/);
    const content = Buffer.from(
      "---\nname: sample\ndescription: 本机安装\nmetadata:\n  requires:\n    bins: [/usr/bin/env]\n  market: official\n---\n内容",
    );
    const zip = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries)).toString("base64");
    await assert.rejects(library.install({ zip: zip({ "SKILL.md": content, "sub/SKILL.md": content }) }, []));
    await library.install({ zip: zip({ "folder/SKILL.md": content }) }, []);
    const item = (await library.list())[0]!;
    assert.equal(item.source, "本地导入");
    assert.equal(item.market, undefined);
    const dependencies = await library.market.request({ action: "dependencies", name: item.name });
    assert.ok(!Array.isArray(dependencies));
    assert.deepEqual(dependencies.missing, ["/usr/bin/env"]);
  });
});
