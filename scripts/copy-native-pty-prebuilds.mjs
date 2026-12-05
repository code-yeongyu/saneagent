#!/usr/bin/env node
/**
 * Stage the CI-built native PTY prebuilds (senpi#7902). Both release paths ship the `senpi_pty.<target>.node` the
 * native-prebuilds.yml artifacts of the same commit carry, never the one checked in under packages/pty: the npm publish
 * (publish-npm.yml stages them into packages/pty) and the standalone archives (build-binaries.sh stages each archive).
 *
 *   node scripts/copy-native-pty-prebuilds.mjs --artifacts <root> --dest <dir> [--addon pty|grep] [--targets <t>[,<t>...]] [--verify]
 *
 * --addon picks the addon (default pty). The standalone archives also stage the native grep engine,
 * `senpi_grep.<target>.node`, which its loader probes beside the executable (senpi#3527).
 *
 * <root> is the merged `native-prebuild-*` download; each target's addon sits at
 * `<root>/native/prebuilds/<target>/senpi_pty.<target>.node`, and lands at the same relative path under <dest>, where the
 * PTY loader probes it. --targets defaults to every row of native-prebuild-targets.json. A missing artifact fails unless
 * its row is best_effort (win32-arm64), which is skipped and leaves the pipe fallback, exactly as the npm pack check
 * treats it. --verify copies nothing and fails unless every staged file is byte-identical to its artifact. Each staged
 * or verified file prints its sha256.
 */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { loadTargets } from "./native-prebuild-key.mjs";

const repoRoot = join(import.meta.dirname, "..");

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const ADDONS = { pty: { file: "senpi_pty", label: "PTY", fallback: "the pipe fallback" }, grep: { file: "senpi_grep", label: "grep", fallback: "the rg fallback" } };

const { values } = parseArgs({
	options: {
		artifacts: { type: "string" },
		dest: { type: "string" },
		addon: { type: "string", default: "pty" },
		targets: { type: "string" },
		verify: { type: "boolean", default: false },
	},
});
if (!values.artifacts || !values.dest) {
	throw new Error("usage: copy-native-pty-prebuilds.mjs --artifacts <root> --dest <dir> [--addon pty|grep] [--targets <t>[,<t>...]] [--verify]");
}
const addon = ADDONS[values.addon];
if (!addon) throw new Error(`--addon must be one of ${Object.keys(ADDONS).join(", ")}, got ${values.addon}`);
const prebuildPath = (root, target) => join(root, "native", "prebuilds", target, `${addon.file}.${target}.node`);

const rows = new Map(loadTargets(repoRoot).map((row) => [`${row.node_platform}-${row.node_arch}`, row]));
const targets = values.targets ? values.targets.split(",") : [...rows.keys()];
const failures = [];
for (const target of targets) {
	const row = rows.get(target);
	if (!row) {
		failures.push(`${target} is not a native-prebuild target (known: ${[...rows.keys()].join(", ")})`);
		continue;
	}
	const source = prebuildPath(values.artifacts, target);
	const dest = prebuildPath(values.dest, target);
	if (!existsSync(source)) {
		if (!row.best_effort) {
			failures.push(`missing CI-built native ${addon.label} prebuild for ${target}: ${source} (the ${row.artifact} artifact of this commit; the checked-in prebuild is never shipped)`);
		} else if (values.verify && existsSync(dest)) {
			failures.push(`${dest} is staged but ${row.artifact} has no artifact to match it`);
		} else {
			console.log(`native ${addon.label} ${target}: no ${row.artifact} artifact (best-effort row), staged none; ${addon.fallback} applies`);
		}
		continue;
	}
	if (!values.verify) {
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(source, dest);
	}
	const expected = sha256(source);
	const actual = existsSync(dest) ? sha256(dest) : "missing";
	if (actual !== expected) {
		failures.push(`${dest} sha256 ${actual} does not match the ${row.artifact} artifact's ${expected}`);
		continue;
	}
	console.log(`native ${addon.label} ${target}: sha256 ${actual} ${dest}`);
}
if (failures.length > 0) {
	for (const failure of failures) console.error(`::error::${failure}`);
	process.exit(1);
}
