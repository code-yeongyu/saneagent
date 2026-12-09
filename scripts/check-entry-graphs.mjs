#!/usr/bin/env node
/**
 * Entry points are cost contracts.
 *
 * A package's `exports` map is the only place that says which modules are public, and one stray
 * `export *` can silently make a narrow entry drag an entire barrel: importing a 1-file pure
 * function through a barrel costs ~37 MB of evaluated module graph, and nothing fails until someone
 * measures a process. This walks the value-import graph of every declared entry point and enforces a
 * budget per entry, so that regression fails at commit time instead.
 *
 * Only value imports count. `import type` / `export type` are erased before Node sees them.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Workspace package name -> its source root, so cross-package imports are followed. */
const WORKSPACE = {
	"@earendil-works/chord": "packages/chord/src",
	"@earendil-works/pi-ai": "packages/ai/src",
	"@earendil-works/pi-agent-core": "packages/agent/src",
	"@earendil-works/pi-realm-registry": "packages/realm-registry/src",
	"@earendil-works/pi-telemetry": "packages/telemetry/src",
	"@earendil-works/pi-tui": "packages/tui/src",
};

/**
 * Budgets are deliberate. `.` and `./node` are batteries-included entries and stay unbounded; every
 * narrow entry states the graph it is allowed to reach. A wildcard entry may name one expanded export in
 * `overrides` with its own `maxFiles`, so one justified chain does not raise the budget of every sibling.
 */
const BUDGETS = {
	"packages/ai": {
		"./models": {
			// Fork: models.ts also carries credential-pool slots, models-store and catalog max lookup (21 files at the v1.0.0 sync).
			// +1 (senpi#2893): utils/oauth-refresh-error.ts, the typed transient/permanent refresh classification auth/resolve.ts raises.
			// +1 (senpi#3292): google-thinking-generation.ts, the type-only leaf inferring the level map of generation-4 rows.
			// +1 (senpi#3378): model-cost.ts, the type-only leaf that picks the cost card in force for a request.
			// +1 (senpi#3858): auth/credential-read.ts, the credential-store read auth/resolve.ts wraps in ModelsError.
			// +1 (senpi#3858): utils/config-reference-error.ts, the typebox-free error a slot read raises for an unresolved reference.
			// +1 (senpi#4272): utils/assistant-capture.ts, the type-only capture leaf utils/event-stream.ts imports (via api/lazy.ts).
			// +1 (senpi#4282): utils/provider-error.ts, the redaction every provider stream applies at its boundary.
			// +3 (senpi#4283): the one-pass token-wise redactor provider-error.ts runs, split by responsibility to stay under
			// 250 pure LOC per file: utils/secret-redaction.ts (the state machine), utils/secret-classifier.ts (credential
			// words, key prefixes, JWTs) and utils/secret-lexer.ts (token and delimiter units). Measured: 31 files.
			// +2 (senpi#4272 S02c): assistant-capture-record.ts separates frozen-value construction to keep files
			// below 250 pure LOC; assistant-seed-frontier.ts shares the producer/projector frontier contract.
			// Both are browser-safe leaves without new runtime dependencies. Measured: 33 files.
			// +1 (senpi#4099): auth/pool/login-id.ts, the one-function leaf that stamps a fresh loginId on a sign-in's
			// credential so a re-login (never a token refresh) releases a billing-pinned fallback. Measured: 34 files.
			// +3 (senpi#3975): api/lazy.ts keeps the diagnostic a credential pool attaches to its all-blocked refusal
			// (a rate limit with the soonest unblock time), read through provider-diagnostic.ts, which validates it
			// against utils/provider-diagnostic-vocabulary.ts from utils/provider-diagnostic-carrier.ts. All three are
			// dependency-free leaves. Measured with senpi#4099 in the graph: 36 files.
			// +1 (senpi#8286): provider-diagnostic-account-pool.ts, the dependency-free leaf provider-diagnostic.ts validates
			// an all-blocked pool's per-account list and next step with. Measured: 37 files.
			// +2 (senpi#5107): auth/sign-out-gate.ts, the dependency-free leaf that scopes a running sign-out to one account,
			// and auth/refused-refresh.ts, which clears a refused refresh token using only modules already in this graph.
			// Measured: 39 files.
			// +1 (senpi#3407): auth/oauth-refresh-continuity.ts, the dependency-free leaf oauth-refresh.ts binds a completed
			// refresh to its tokens and compares the accounts of two credentials with. Measured: 40 files.
			maxFiles: 40,
			forbid: ["providers/", "models.generated.ts", "index.ts", "utils/validation.ts", "utils/typebox-helpers.ts"],
		},
		"./utils/*": {
			maxFiles: 3,
			// senpi#4283: every provider stream redacts its error at the boundary, so event-stream.ts reaches
			// provider-error.ts and the three redactor modules (secret-redaction, secret-classifier, secret-lexer).
			// S02c adds the two capture leaves described above. Measured: event-stream 8 files,
			// provider-error 4; every other ./utils/* entry stays at 3.
			overrides: { "./utils/event-stream": 8, "./utils/provider-error": 4 },
			forbid: ["providers/", "api/", "index.ts"],
		},
	},
	"packages/agent": {
		"./harness/runtime/reducer": { maxFiles: 1 },
		// The read folder a Worker-bundled tool host imports: no agent loop, no AI package (tools-core in coding-agent).
		"./read-folders": { maxFiles: 10, forbid: ["packages/ai/", "agent-loop.ts", "harness/runtime/", "harness/env/"] },
		"./harness/context": { maxFiles: 6, forbid: ["harness/runtime/", "harness/execution/", "packages/ai/"] },
		// 6: windows-process-tree.ts, the leaf that plans Windows tree kills by creation time (senpi#2999).
		"./harness/env/nodejs": { maxFiles: 6, forbid: ["packages/ai/", "harness/runtime/"] },
		"./harness/session": { maxFiles: 25, forbid: ["harness/runtime/", "harness/execution/", "packages/ai/src/index.ts"] },
	},
};

const SPEC = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)([^;]*?\sfrom\s*)?["']([^"']+)["']/g;

function resolveSpec(spec, fromFile) {
	if (spec.startsWith("node:")) return null;
	if (spec.startsWith(".")) {
		const base = resolve(dirname(fromFile), spec);
		for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		}
		return null;
	}
	for (const [name, src] of Object.entries(WORKSPACE)) {
		if (spec === name) return resolve(ROOT, src, "index.ts");
		if (!spec.startsWith(`${name}/`)) continue;
		const tail = spec.slice(name.length + 1);
		for (const candidate of [`${tail}.ts`, `${tail}/index.ts`, tail]) {
			const file = resolve(ROOT, src, candidate);
			if (existsSync(file) && statSync(file).isFile()) return file;
		}
	}
	return null; // external dependency: not part of the workspace graph
}

function walk(entryFile) {
	const seen = new Set();
	const queue = [entryFile];
	while (queue.length > 0) {
		const file = queue.pop();
		if (seen.has(file) || file.endsWith(".json")) continue;
		seen.add(file);
		for (const match of readFileSync(file, "utf8").matchAll(SPEC)) {
			const target = resolveSpec(match[2], file);
			if (target) queue.push(target);
		}
	}
	return seen;
}

/** `./dist/harness/context.js` in the exports map is `src/harness/context.ts` on disk. */
function sourceFor(pkgDir, distPath) {
	const rel = distPath.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts");
	const file = resolve(ROOT, pkgDir, "src", rel);
	return existsSync(file) ? file : undefined;
}

function expand(pkgDir, entry, target) {
	if (!entry.includes("*")) return [[entry, target]];
	const dir = resolve(ROOT, pkgDir, "src", dirname(target.replace(/^\.\/dist\//, "")));
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".ts"))
		.map((name) => [entry.replace("*", name.replace(/\.ts$/, "")), target.replace("*", name.replace(/\.ts$/, ""))]);
}

let failures = 0;
for (const [pkgDir, budgets] of Object.entries(BUDGETS)) {
	const manifest = JSON.parse(readFileSync(resolve(ROOT, pkgDir, "package.json"), "utf8"));
	for (const [entry, budget] of Object.entries(budgets)) {
		const declared = manifest.exports?.[entry];
		if (!declared) {
			console.error(`${pkgDir} declares no export "${entry}" but a budget exists for it`);
			failures += 1;
			continue;
		}
		// An export served from a bundle names its compiled module through its declaration (scripts/bundle-entry-points.mjs).
		const target =
			typeof declared === "string"
				? declared
				: declared.import?.startsWith("./dist/bundle/")
					? declared.types.replace(/\.d\.ts$/, ".js")
					: declared.import;
		for (const [name, distPath] of expand(pkgDir, entry, target)) {
			const source = sourceFor(pkgDir, distPath);
			if (!source) {
				console.error(`${pkgDir} export "${name}" points at ${distPath}, which has no source file`);
				failures += 1;
				continue;
			}
			const graph = [...walk(source)].map((file) => relative(ROOT, file));
			const maxFiles = budget.overrides?.[name] ?? budget.maxFiles;
			console.log(`${pkgDir} export "${name}": ${graph.length} files (budget ${maxFiles})`);
			if (graph.length > maxFiles) {
				console.error(
					`${pkgDir} export "${name}" reaches ${graph.length} files, budget ${maxFiles}\n` +
						graph.map((file) => `    ${file}`).join("\n"),
				);
				failures += 1;
			}
			for (const pattern of budget.forbid ?? []) {
				const hit = graph.filter((file) => file.includes(pattern));
				if (hit.length > 0) {
					console.error(`${pkgDir} export "${name}" must not reach ${pattern}:\n${hit.map((f) => `    ${f}`).join("\n")}`);
					failures += 1;
				}
			}
		}
	}
}

if (failures > 0) {
	console.error(`\n${failures} entry-point budget violation(s).`);
	process.exit(1);
}
console.log("Entry point graphs are within budget.");
