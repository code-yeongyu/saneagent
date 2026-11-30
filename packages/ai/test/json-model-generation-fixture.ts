import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Api, Model } from "../src/types.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/** JSON-only generation reads the shipped catalogs but does not rewrite source shards. */
export function copyJsonModelGenerationFixture(destination: string): void {
	for (const entry of [
		"package.json",
		"scripts",
		"src/providers/data",
		"src/api/cloudflare.ts",
		"src/utils/provider-env.ts",
		"src/utils/openai-input-cap.ts",
		"src/providers/opengateway-catalog.ts",
		"src/providers/radius-config.ts",
	]) {
		const target = join(destination, entry);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(packageRoot, entry), target, { recursive: true });
	}
}

export interface ModelsDevGeneration {
	/** The provider whose generated rows are returned. */
	provider: string;
	/** The models.dev `api.json` body the generator fetches. */
	modelsDev: Record<string, { models: Record<string, Record<string, unknown>> }>;
	/** Replaces the provider's committed catalog: what the previous generation shipped. */
	shipped: Record<string, Record<string, unknown>>;
}

/**
 * Runs JSON-only generation in an isolated package copy against a stubbed models.dev response and returns
 * the generated rows of `provider`, keyed by model id.
 */
export function generateFromModelsDev({
	provider,
	modelsDev,
	shipped,
}: ModelsDevGeneration): Record<string, Model<Api>> {
	const root = mkdtempSync(join(tmpdir(), "senpi-model-generation-"));
	try {
		const isolated = join(root, "package");
		copyJsonModelGenerationFixture(isolated);
		writeFileSync(join(isolated, `src/providers/data/${provider}.json`), JSON.stringify(shipped));
		const preload = join(root, "catalog.mjs");
		writeFileSync(
			preload,
			`const catalog = ${JSON.stringify(modelsDev)};
globalThis.fetch = async (input) => {
	const url = String(input);
	if (url === "https://models.dev/api.json") return Response.json(catalog);
	if (url === "https://openrouter.ai/api/v1/models" ||
		url === "https://ai-gateway.vercel.sh/v1/models" ||
		url === "https://apis.opengateway.ai/v1/models" ||
		url.includes("api.nvidia.com")) return Response.json({ data: [] });
	throw new Error("Unexpected fetch: " + url);
};`,
		);
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				pathToFileURL(preload).href,
				"scripts/generate-models.ts",
				"--json-only",
				"--json-output",
				join(root, "output"),
			],
			{ cwd: isolated, encoding: "utf8", timeout: 30_000 },
		);
		if (result.status !== 0) {
			throw new Error(`model generation exited ${result.status}\n${result.stdout}\n${result.stderr}`);
		}
		return JSON.parse(readFileSync(join(root, `output/providers/${provider}.json`), "utf8")) as Record<
			string,
			Model<Api>
		>;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
