import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface ImportGraphProbeResult {
	entries: Array<{ phase: "resolve" | "load"; specifier?: string; url: string }>;
	globalsAdded: string[];
}

// senpi#5818: synchronous in-thread hooks with one write at exit. `register()` ran the hooks on a separate thread and
// appended every event to the log, so each of the ~5,250 events cost a cross-thread round trip plus an
// open/write/close; on a starved host that, not the import, took the test past its timeout. The recorded set stays the
// one `register()` produced: `require()` resolves (and the CommonJS loads only they reach) are skipped, and each URL's
// load is recorded once (in-thread hooks see a builtin's load on every import of it).
const hookSource = `
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
const lines = [];
const imported = new Set();
const loaded = new Set();
process.on("exit", () => writeFileSync(process.env.PI_IMPORT_GRAPH_LOG, lines.join("")));
const fromRequire = (context) => Array.isArray(context.conditions) && context.conditions.includes("require");
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!fromRequire(context)) {
      imported.add(result.url);
      lines.push(JSON.stringify({ phase: "resolve", specifier, url: result.url }) + "\\n");
    }
    return result;
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (imported.has(url) && !loaded.has(url)) {
      loaded.add(url);
      lines.push(JSON.stringify({ phase: "load", url }) + "\\n");
    }
    return result;
  },
});
`;

// The driver ends the process itself once the import settles, so a module that leaves a timer or a socket open cannot
// keep the probe alive; an import that never settles exits with Node's unsettled top-level-await status.
const driverSource = `
import { writeFileSync } from "node:fs";
const before = new Set(Reflect.ownKeys(globalThis).map(String));
await import(process.argv[2]);
const globalsAdded = Reflect.ownKeys(globalThis).map(String).filter((key) => !before.has(key));
writeFileSync(process.env.PI_IMPORT_GRAPH_RESULT, JSON.stringify({ globalsAdded }));
process.exit(0);
`;

/**
 * Records the static-import graph Node actually walks while importing
 * `entryPath`, using the same loader-hook probe as
 * `probeModelRuntimeImport`. Deferred (`await import(...)`) modules never
 * appear, so the result is the startup graph a cold CLI process pays for.
 *
 * Evaluating a whole CLI graph is CPU work that grows with the host's load (senpi#4880), so a suite awaits a heavy
 * probe while its file is collected, before any test runs, and its tests only assert on the recorded graph: no
 * result then depends on how long the probe took.
 */
export function probeImportGraph(repoRoot: string, entryPath: string): Promise<ImportGraphProbeResult> {
	return runImportProbe(repoRoot, resolve(entryPath), "pi-import-graph-");
}

export function probeModelRuntimeImport(repoRoot: string, target: "source" | "built"): Promise<ImportGraphProbeResult> {
	const targetPath =
		target === "source"
			? join(repoRoot, "packages/coding-agent/src/core/model-runtime.ts")
			: join(repoRoot, "packages/coding-agent/dist/core/model-runtime.js");
	return runImportProbe(repoRoot, resolve(targetPath), "pi-model-runtime-import-");
}

async function runImportProbe(
	repoRoot: string,
	targetPath: string,
	scratchPrefix: string,
): Promise<ImportGraphProbeResult> {
	const scratch = mkdtempSync(join(tmpdir(), scratchPrefix));
	const logPath = join(scratch, "graph.jsonl");
	const resultPath = join(scratch, "result.json");
	writeFileSync(join(scratch, "register.mjs"), hookSource);
	writeFileSync(join(scratch, "driver.mjs"), driverSource);
	// senpi#5177: this probe used to symlink packages/coding-agent/node_modules/@earendil-works/pi-ai -> packages/ai
	// for the run and remove it afterwards (added with the built model-runtime probe, ce1bfc287a), to pin pi-ai to the
	// probed checkout's own package. It is not needed: every caller asserts assertWorkspaceBuildPrerequisite, which
	// proves pi-ai already resolves into this checkout, and the walked graphs are identical without it (host-lifecycle
	// 70 modules, model-runtime 1,280). It was harmful: the link lived in the shared tree, so a host child in another
	// worker could resolve pi-ai through it and then read dist/index.js after the probe removed it.
	try {
		const args = ["--import", join(scratch, "register.mjs"), join(scratch, "driver.mjs"), targetPath];
		// Node's loader hooks are the probe, including when Vitest itself runs under Bun.
		const child = spawn(process.versions.bun ? "node" : process.execPath, args, {
			cwd: repoRoot,
			env: { ...process.env, PI_IMPORT_GRAPH_LOG: logPath, PI_IMPORT_GRAPH_RESULT: resultPath },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
		});
		const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
		if (code !== 0) throw new Error(`Import probe failed (${targetPath}, exit ${code ?? signal}): ${output}`);
		const { globalsAdded } = JSON.parse(readFileSync(resultPath, "utf8")) as { globalsAdded: string[] };
		const entries = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as ImportGraphProbeResult["entries"][number]);
		return { entries, globalsAdded };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
