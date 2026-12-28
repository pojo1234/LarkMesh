import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import test from "node:test";
import { attachmentInfo, saveAttachments } from "../packages/core/src/conversation/attachments.js";
import { createSendAttachmentTool } from "../packages/core/src/tools/attachment.js";

test("uses original image dimensions even when uploaded as a generic file", () => {
  const data = Buffer.from("89504e470d0a1a0a0000000d49484452000001a4000000c8", "hex");
  assert.deepEqual(attachmentInfo("a.bin", { name: "a.bin", data, quoted: true }),
    { path: "a.bin", quoted: true, widthPx: 420, heightPx: 200 });
  for (const bytes of [data.subarray(0, 12), Buffer.from("code,amount")]) {
    assert.deepEqual(attachmentInfo("a.png", { name: "a.png", data: bytes }), { path: "a.png", quoted: false });
  }
});

test("retains arbitrary attachment bytes without collisions or traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "inbox-test-"));
  try {
    const file = { name: "../report.bin", data: Buffer.alloc(129 * 1024, 255) };
    const [first, second] = await saveAttachments(root, [file, file]);
    const [later] = await saveAttachments(root, [file]);
    assert.match(first!, /batch-[^/]+\/1-report.bin$/);
    assert.equal(new Set([first, second, later]).size, 3);
    assert.deepEqual(await readFile(first!), file.data);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shared attachment tool delegates delivery after reading the workspace file", async () => {
  const data = Buffer.from("report");
  const delivered: unknown[][] = [];
  const tool = createSendAttachmentTool({
    async read(path) {
      assert.equal(path, "output/report.csv");
      return data;
    },
  }, async (...args) => {
    delivered.push(args);
    return { messageId: "reply-1" };
  });
  await tool.execute("tool-1", { kind: "file", path: "output/report.csv" });
  assert.deepEqual(delivered, [["file", "report.csv", data]]);
});
