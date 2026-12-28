import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { loadSkills, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { skillPaths } from "../packages/core/src/config.js";

test("loads the bundled standard skill", () => {
  const result = loadSkillsFromDir({ dir: resolve("skills"), source: "larkmesh" });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.skills.map((skill) => skill.name), ["issue-analysis"]);
});

test("自定义技能目录保留内置排查命令，同名技能仍优先使用自定义版本", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "larkmesh-skills-"));
  try {
    const load = () => loadSkills({ cwd: root, agentDir: root, skillPaths: skillPaths(root), includeDefaults: false }).skills;
    assert.deepEqual(load().map(s => s.name), ["issue-analysis"]);
    await writeFile(resolve(root, "custom.md"), "---\nname: issue-analysis\ndescription: custom\n---\nCustom.");
    assert.deepEqual(load().map(s => s.description), ["custom"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
