import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

test("requires only app credentials when Feishu is enabled", () => {
  assert.doesNotThrow(
    () => loadConfig({ FEISHU_ENABLED: "true", FEISHU_APP_ID: "cli_a", FEISHU_APP_SECRET: "secret" }),
  );
  assert.throws(
    () => loadConfig({ FEISHU_ENABLED: "true", FEISHU_APP_ID: "cli_a" }),
    /FEISHU_APP_SECRET/,
  );
});

test("rejects an unsafe image size limit", () => {
  assert.throws(() => loadConfig({ FEISHU_MAX_IMAGE_BYTES: "20000001" }), /FEISHU_MAX_IMAGE_BYTES/);
});
