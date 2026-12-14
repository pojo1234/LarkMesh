import assert from "node:assert/strict";
import test from "node:test";
import { createSendAttachmentTool, readAttachmentText } from "../src/tools/attachment.js";

test("reads UTF-8 conversation attachments and rejects unsupported input", async () => {
  assert.equal(await readAttachmentText("report.CSV", Buffer.from("状态,数量\n异常,2")), "状态,数量\n异常,2");
  await assert.rejects(readAttachmentText("report.exe", Buffer.from("abc")), /暂支持/);
  await assert.rejects(readAttachmentText("report.log", Buffer.alloc(129 * 1024)), /128 KB/);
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
