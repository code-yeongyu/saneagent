#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// senpi#8011 / senpi#8374: run-tests.mjs inserts no `--maxWorkers` for Vitest (a CLI flag replaces
// the config's own bound), so every Vitest config it drives must apply HEAVY_RUN_WORKERS itself
// through `vitestMaxWorkers`. This census finds each one from the workspace manifests, so a package
// added later, or one left out (sqlite-node was), fails here instead of escaping the budget.

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_CONFIGS = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs"];

/** `{ script, config }` for every workspace script that runs Vitest through run-tests.mjs. */
function vitestRunTestsConfigs() {
	const { workspaces } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const manifests = workspaces.flatMap((pattern) => globSync(`${pattern}/package.json`, { cwd: root }));
	const found = [];
	for (const manifest of manifests) {
		const dir = join(root, dirname(manifest));
		for (const [name, command] of Object.entries(JSON.parse(readFileSync(join(root, manifest), "utf8")).scripts ?? {})) {
			const args = command.split(/\s+/);
			const runner = args.findIndex((arg) => arg.endsWith("run-tests.mjs"));
			if (runner < 0 || args[runner + 1] !== "vitest") continue;
			const flag = args.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
			const explicit = flag < 0 ? undefined : args[flag].includes("=") ? args[flag].split("=")[1] : args[flag + 1];
			const config = explicit ?? DEFAULT_CONFIGS.find((file) => existsSync(join(dir, file)));
			found.push({ script: `${relative(root, dir)}:${name}`, dir, config });
		}
	}
	return found;
}

/** The `maxWorkers` the config module declares, imported in a fresh process under `env`. */
function declaredMaxWorkers(dir, config, env) {
	const source = `const { default: c } = await import(${JSON.stringify(pathToFileURL(join(dir, config)).href)});
const r = typeof c === "function" ? await c({ command: "serve", mode: "test" }) : c;
console.log(JSON.stringify(r.test?.maxWorkers ?? null));`;
	const stdout = execFileSync(process.execPath, ["--input-type=module", "--eval", source], {
		cwd: dir,
		env,
		encoding: "utf8",
		timeout: 30_000,
	});
	return JSON.parse(stdout.trim().split("\n").at(-1));
}

describe("Vitest worker budget census", () => {
	const configs = vitestRunTestsConfigs();

	it("finds the Vitest suites run-tests.mjs drives", () => {
		assert.ok(configs.length >= 10, `only ${configs.length} found`);
		assert.ok(configs.some(({ script }) => script.startsWith("packages/session-backends/sqlite-node:")));
	});

	for (const ci of [undefined, "true"]) {
		it(`every such config lowers its workers to HEAVY_RUN_WORKERS=1 (CI=${ci ?? "unset"})`, () => {
			const env = { ...process.env, HEAVY_RUN_WORKERS: "1" };
			delete env.CI;
			delete env.GITHUB_ACTIONS;
			delete env.VITEST_MAX_WORKERS;
			if (ci) env.CI = ci;
			const escaped = [];
			for (const { script, dir, config } of configs) {
				if (!config) {
					escaped.push(`${script}: no Vitest config file applies the budget`);
					continue;
				}
				const maxWorkers = declaredMaxWorkers(dir, config, env);
				if (maxWorkers !== 1) escaped.push(`${script} (${config}): maxWorkers ${maxWorkers}`);
			}
			assert.deepEqual(escaped, []);
		});
	}
});
