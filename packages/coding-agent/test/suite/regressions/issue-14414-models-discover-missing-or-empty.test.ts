import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelConfig } from "../../../src/core/model-config.ts";
import { discoverModels } from "../../../src/engine/models.ts";

// oh-my-openagent#14414: `models discover` without a declared provider explains what it needs.
describe("models discover without a declared OpenAI-compatible provider", () => {
	let agentDir: string;
	let modelsPath: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "senpi-14414-"));
		modelsPath = join(agentDir, "models.json");
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function failure(provider: string): Promise<{ code: string; message: string }> {
		const result = await discoverModels({ agentDir }, { provider });
		if (result.kind === "ok") throw new Error("discovery unexpectedly succeeded");
		return result.error;
	}

	it.each([
		["a missing models.json", undefined],
		["an empty models.json", ""],
		["a whitespace-only models.json", "  \n"],
		["an empty object", "{}"],
		["a file declaring another provider", JSON.stringify({ providers: { other: { baseUrl: "http://x/v1" } } })],
	])("#given %s #when discovering an undeclared provider #then it says to declare one", async (_case, content) => {
		if (content !== undefined) writeFileSync(modelsPath, content);

		const error = await failure("my-endpoint");

		expect(error.code).toBe("discovery_failed");
		expect(error.message).toContain(`Provider "my-endpoint" is not declared in ${modelsPath}`);
		expect(error.message).toContain("OpenAI-compatible");
		expect(error.message).not.toMatch(/ENOENT|Unexpected EOF|JSON Parse error/);
	});

	it("#given no declaration #when discovering a built-in provider #then it says built-in catalogs refresh on their own", async () => {
		const error = await failure("openai");

		expect(error.code).toBe("discovery_failed");
		expect(error.message).toContain('"openai" is a built-in provider');
		expect(error.message).not.toContain("ENOENT");
	});

	it("#given an empty models.json #when it is loaded #then it declares no custom providers", async () => {
		writeFileSync(modelsPath, " \n");

		expect((await ModelConfig.load(modelsPath)).getError()).toBeUndefined();
		expect(ModelConfig.loadSync(modelsPath).getError()).toBeUndefined();
	});
});
