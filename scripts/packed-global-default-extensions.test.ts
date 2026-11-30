import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

// An npm install of the published package loads the global default extensions (diff, files, prompt-url-widget, tps)
// like a checkout does. The published package ships the bundle and no per-file dist modules, and the resource loader
// only seeds a default's shim while its builtin module exists on disk, so a packed install loaded none of them.
const repo = resolve(import.meta.dir, "..");
const builtPackage = join(repo, "packages/coding-agent");
const GLOBAL_DEFAULTS = ["diff", "files", "prompt-url-widget", "tps"];
const loadedSchema = z.object({
	extensions: z.array(z.object({ path: z.string(), events: z.array(z.string()), commands: z.array(z.string()) })),
	errors: z.array(z.string()),
});
// What each default registers when its factory runs, so a default that loads but does nothing still fails.
const SIGNATURES: Record<string, { events?: string; command?: string }> = {
	diff: { command: "diff" },
	files: { command: "files" },
	"prompt-url-widget": { events: "before_agent_start" },
	tps: { events: "message_end" },
};

let root: string;
let packageRoot: string;

/** Packs the package as npm publishes it (the manifest's `files`) and extracts it into an install root. */
function installPackedPackage(): string {
	root = mkdtempSync(join(tmpdir(), "senpi-packed-defaults-"));
	const packDir = join(root, "pack");
	mkdirSync(packDir);
	const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packDir], {
		cwd: builtPackage,
		encoding: "utf8",
		timeout: 120_000,
	});
	expect(pack.status, pack.stderr).toBe(0);
	const [{ filename }] = z.array(z.object({ filename: z.string() })).parse(JSON.parse(pack.stdout));
	const modules = join(root, "node_modules");
	const target = join(modules, "@code-yeongyu", "senpi");
	mkdirSync(target, { recursive: true });
	const extract = spawnSync("tar", ["-xzf", join(packDir, filename), "-C", target, "--strip-components=1"], {
		encoding: "utf8",
	});
	expect(extract.status, extract.stderr).toBe(0);
	// Dependencies resolve from the checkout, as an install would provide them; the package itself is the packed copy.
	for (const entry of readdirSync(join(repo, "node_modules"))) {
		if (entry === "@code-yeongyu" || entry === ".bin") continue;
		symlinkSync(join(repo, "node_modules", entry), join(modules, entry));
	}
	for (const entry of readdirSync(join(repo, "node_modules/@code-yeongyu"))) {
		if (entry !== "senpi") symlinkSync(join(repo, "node_modules/@code-yeongyu", entry), join(modules, "@code-yeongyu", entry));
	}
	return target;
}

/** Loads the packed package's resources the way a session does and lists the extensions it registered. */
function loadedExtensions(runtime: "node" | "bun") {
	const agentDir = mkdtempSync(join(root, "agent-"));
	const cwd = mkdtempSync(join(root, "cwd-"));
	const script = `
		const { DefaultResourceLoader, SettingsManager } = await import(${JSON.stringify(join(packageRoot, "dist/bundle/index.js"))});
		const loader = new DefaultResourceLoader({ cwd: ${JSON.stringify(cwd)}, agentDir: ${JSON.stringify(agentDir)}, settingsManager: SettingsManager.inMemory({ defaultProjectTrust: "always" }) });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		console.log(JSON.stringify({ extensions: extensions.map((extension) => ({ path: extension.path, events: [...extension.handlers.keys()], commands: [...(extension.commands?.keys() ?? [])] })), errors: errors.map((error) => error.path + ": " + error.error) }));
	`;
	const args = runtime === "node" ? ["--input-type=module", "-e", script] : ["-e", script];
	// Defaults are seeded into the global agent dir only, so the loader's agent dir is made the global one. A package dir
	// override inherited from a launching engine would point the loader at that engine instead of the packed copy.
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith("_PACKAGE_DIR")));
	const result = spawnSync(runtime, args, {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
		env: { ...env, HOME: cwd, SENPI_CODING_AGENT_DIR: agentDir },
	});
	expect(result.status, result.stderr).toBe(0);
	const lines = result.stdout.trim().split("\n");
	return { agentDir, loaded: loadedSchema.parse(JSON.parse(lines[lines.length - 1] ?? "")) };
}

const runtimes = ["node", "bun"] as const;
const loadedByRuntime = new Map<(typeof runtimes)[number], ReturnType<typeof loadedExtensions>>();

beforeAll(() => {
	const build = spawnSync("node", ["scripts/build-coding-agent-bundle.mjs"], { cwd: repo, encoding: "utf8", timeout: 120_000 });
	expect(build.status, build.stderr).toBe(0);
	packageRoot = installPackedPackage();
	for (const runtime of runtimes) loadedByRuntime.set(runtime, loadedExtensions(runtime));
}, 420_000);

afterAll(() => {
	if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe.each(runtimes)("a packed install under %s", (runtime) => {
	test("loads every global default extension", () => {
		const result = loadedByRuntime.get(runtime);
		if (result === undefined) throw new Error(`no load result for ${runtime}`);
		const { agentDir, loaded } = result;

		expect(loaded.errors).toEqual([]);
		for (const id of GLOBAL_DEFAULTS) {
			const extension = loaded.extensions.find((entry) => entry.path === join(agentDir, "extensions", `${id}.js`));
			const signature = SIGNATURES[id] ?? {};
			expect({ id, loaded: extension !== undefined }).toEqual({ id, loaded: true });
			if (signature.command !== undefined) expect({ id, commands: extension?.commands }).toEqual({ id, commands: expect.arrayContaining([signature.command]) });
			if (signature.events !== undefined) expect({ id, events: extension?.events }).toEqual({ id, events: expect.arrayContaining([signature.events]) });
		}
	});
});
