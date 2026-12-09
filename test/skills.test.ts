import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

test("loads the bundled standard skill", () => {
  const result = loadSkillsFromDir({ dir: resolve("skills"), source: "larkmesh" });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.skills.map((skill) => skill.name), ["issue-analysis"]);
});
