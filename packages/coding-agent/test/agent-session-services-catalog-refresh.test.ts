import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";

const NEW_ID = "catalog-background-refresh-new-model";

function catalogFetch(): ReturnType<typeof vi.fn> {
	return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname !== "/api/models/providers/anthropic") return new Response(null, { status: 404 });
		return Response.json(
			[
				{
					id: NEW_ID,
					name: "New model",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: "https://api.anthropic.com",
					reasoning: true,
					input: ["text"],
					cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 8192,
				},
			],
			{ headers: { "last-modified": new Date(Date.now() + 86_400_000).toUTCString() } },
		);
	});
}

describe("createAgentSessionServices background catalog refresh", () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	// The network pass only fetches catalogs for providers holding a credential.
	async function services() {
		vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
		const dir = mkdtempSync(join(tmpdir(), "senpi-catalog-bg-"));
		dirs.push(dir);
		return createAgentSessionServices({ cwd: dir, agentDir: join(dir, "agent") });
	}

	it("lists a model id served only by the remote catalog once the refresh settles", async () => {
		vi.stubEnv("PI_OFFLINE", undefined);
		const fetchMock = catalogFetch();
		vi.stubGlobal("fetch", fetchMock);
		const result = await services();
		await result.catalogRefresh;
		expect(fetchMock).toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).toContain(NEW_ID);
	});

	it("never fetches under PI_OFFLINE", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const fetchMock = catalogFetch();
		vi.stubGlobal("fetch", fetchMock);
		const result = await services();
		await result.catalogRefresh;
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.modelRegistry.getAll().map((model) => model.id)).not.toContain(NEW_ID);
	});
});
