import assert from "node:assert/strict";
import { test } from "node:test";
import { hasSink, isSource } from "./check-posthog-sinks.mjs";

test("each PostHog sink shape is caught", () => {
  for (const source of [
    'import { PostHog } from "posthog-node"',
    'const p = require("posthog-js")',
    "const client = new PostHog(key)",
    'fetch("https://us.i.posthog.com/capture/")',
    `const key = "phc_${"abcdefgh12345678"}"`,
    'post("/batch/")',
  ])
    assert.equal(hasSink(source), true, source);
});

test("collector and unrelated code is not a sink", () => {
  for (const source of ['fetch("https://t.omo.dev/v1/logs")', "const posthogDocs = 1", 'route("/api/capture-screen")'])
    assert.equal(hasSink(source), false, source);
});

test("tests, fixtures, docs and vendored trees are not scanned", () => {
  assert.equal(isSource("src/telemetry.ts"), true);
  for (const path of ["src/a.test.ts", "test/x.ts", "docs/a.ts", "node_modules/p/i.js", "src/types.d.ts"]) assert.equal(isSource(path), false, path);
});
