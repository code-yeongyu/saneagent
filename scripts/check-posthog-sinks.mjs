// No direct PostHog sink (oh-my-openagent#15976): product events go to the omo collector, the only PostHog writer.
// Scans tracked source for a PostHog SDK import, an ingest host or endpoint, or a project key. The allowlist is EMPTY by
// design; a new sink fails CI. Tests, fixtures, docs and vendored trees are not scanned.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "out", ".repos", "vendor", "test", "tests", "__tests__", "fixtures", "docs"]);

export function isSource(path) {
  if (!/\.(?:[cm]?[jt]sx?|rs|py|go|swift|kt)$/.test(path) || /\.d\.[cm]?ts$/.test(path)) return false;
  if (/\.(?:test|spec|fixture)\./.test(path)) return false;
  if (path.endsWith("check-posthog-sinks.mjs")) return false;
  return !path.split("/").some((part) => SKIPPED_DIRS.has(part));
}

export function hasSink(source) {
  return (
    /\b(?:from|import|require(?:\.resolve)?)\s*(?:\(\s*)?["'](?:posthog(?:-[\w-]+)?|@posthog\/[\w/-]+)(?:\/[^"']*)?["']/.test(source) ||
    /\bnew\s+PostHog\b/.test(source) ||
    /\b[a-z0-9-]+\.i\.posthog\.com\b/i.test(source) ||
    /\bphc_[a-zA-Z0-9_]{8,}/.test(source) ||
    /["'`](?:https?:\/\/[^\s"'`]*posthog[^\s"'`]*)?\/(?:batch|capture|i\/v0\/e)\/?["'`]/i.test(source)
  );
}

export function check(root) {
  const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((path) => path !== "" && isSource(path));
  const sinks = paths.filter((path) => hasSink(readFileSync(resolve(root, path), "utf8")));
  return { scanned: paths.length, sinks };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { scanned, sinks } = check(resolve(fileURLToPath(import.meta.url), "../.."));
  for (const path of sinks) console.error(`${path}: direct PostHog client, ingest endpoint or project key; send through the omo collector`);
  console.log(`posthog-sinks: ${scanned} source files; ${sinks.length} sinks (allowlist is empty)`);
  if (sinks.length > 0) process.exitCode = 1;
}
