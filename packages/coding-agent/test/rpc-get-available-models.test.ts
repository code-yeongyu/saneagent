import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { MOCK_API_KEY, MOCK_PROVIDER, startFakeModelServer } from "./helpers/rpc-fake-model.ts";
import { hermeticProviderEnv } from "./helpers/rpc-hermetic.ts";
import { assertWorkspaceBuildPrerequisite } from "./support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const testDirectory = dirname(fileURLToPath(import.meta.url));

const syntheticModels = [
	{
		id: "test-reasoning-model",
		api: "anthropic-messages" as const,
		reasoning: true,
		contextWindow: 200_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	{
		id: "test-non-reasoning-model",
		api: "anthropic-messages" as const,
		reasoning: false,
		contextWindow: 48_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	{
		id: "test-alias-model",
		api: "anthropic-messages" as const,
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	{
		id: "test-alias-model-fast",
		api: "anthropic-messages" as const,
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		serviceTier: "priority" as const,
		upstreamModelId: "test-alias-model",
	},
	{
		// An id of the xhigh family: only the explicit null keeps xhigh out of its levels.
		id: "gpt-5.5",
		api: "anthropic-messages" as const,
		reasoning: true,
		thinkingLevelMap: { xhigh: null },
		contextWindow: 200_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
];

describe("get_available_models supported thinking levels", () => {
	let client: RpcClient;
	let cleanup: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		const fakeModelServer = await startFakeModelServer();
		const agentDirectory = join(tmpdir(), `senpi-rpc-models-${Date.now()}`);
		mkdirSync(agentDirectory, { recursive: true });
		writeFileSync(
			join(agentDirectory, "models.json"),
			`${JSON.stringify(
				{
					providers: {
						[MOCK_PROVIDER]: {
							baseUrl: fakeModelServer.origin,
							apiKey: MOCK_API_KEY,
							api: "anthropic-messages",
							models: syntheticModels.map((model) => ({ ...model, baseUrl: fakeModelServer.origin })),
						},
					},
				},
				null,
				2,
			)}\n`,
		);
		writeFileSync(
			join(agentDirectory, "settings.json"),
			`${JSON.stringify({ compaction: { keepRecentTokens: 1 } })}\n`,
		);
		client = new RpcClient({
			cliPath: join(testDirectory, "..", "src", "cli.ts"),
			cwd: join(testDirectory, ".."),
			env: {
				...hermeticProviderEnv(),
				ANTHROPIC_API_KEY: MOCK_API_KEY,
				PI_OFFLINE: "1",
				SENPI_CODING_AGENT_DIR: agentDirectory,
			},
			provider: MOCK_PROVIDER,
			model: syntheticModels[0].id,
		});
		cleanup = async () => {
			await client.stop();
			await fakeModelServer.close();
			rmSync(agentDirectory, { recursive: true, force: true });
		};
		await client.start();
	});

	afterAll(async () => {
		await cleanup?.();
		cleanup = undefined;
	});

	test.each([
		["a synthetic reasoning model", "test-reasoning-model", ["off", "minimal", "low", "medium", "high"]],
		["a synthetic non-reasoning model", "test-non-reasoning-model", ["off"]],
		["an xhigh-family model that maps xhigh to null", "gpt-5.5", ["off", "minimal", "low", "medium", "high"]],
	])("returns the supported levels for %s", async (_label, id, levels) => {
		const models = await client.getAvailableModels();

		expect(models.find((candidate) => candidate.id === id)?.supportedThinkingLevels).toEqual(levels);
	});
});

// #3666: a models.json alias definition leaves the pairing off the raw Model object, so the reply must
// carry the tier and upstream id the registry resolved, the same values senpi uses to start the alias.
describe("get_available_models resolved service tier", () => {
	let client: RpcClient;
	let cleanup: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		const fakeModelServer = await startFakeModelServer();
		const agentDirectory = join(tmpdir(), `senpi-rpc-models-tier-${Date.now()}`);
		mkdirSync(agentDirectory, { recursive: true });
		writeFileSync(
			join(agentDirectory, "models.json"),
			`${JSON.stringify({
				providers: {
					[MOCK_PROVIDER]: {
						baseUrl: fakeModelServer.origin,
						apiKey: MOCK_API_KEY,
						api: "anthropic-messages",
						models: syntheticModels.map((model) => ({ ...model, baseUrl: fakeModelServer.origin })),
					},
				},
			})}\n`,
		);
		client = new RpcClient({
			cliPath: join(testDirectory, "..", "src", "cli.ts"),
			cwd: join(testDirectory, ".."),
			env: {
				...hermeticProviderEnv(),
				ANTHROPIC_API_KEY: MOCK_API_KEY,
				PI_OFFLINE: "1",
				SENPI_CODING_AGENT_DIR: agentDirectory,
			},
			provider: MOCK_PROVIDER,
			model: "test-alias-model",
		});
		cleanup = async () => {
			await client.stop();
			await fakeModelServer.close();
			rmSync(agentDirectory, { recursive: true, force: true });
		};
		await client.start();
	});

	afterAll(async () => {
		await cleanup?.();
		cleanup = undefined;
	});

	test("reports the alias's priority tier and upstream id from its models.json definition", async () => {
		const models = await client.getAvailableModels();
		const alias = models.find((candidate) => candidate.id === "test-alias-model-fast");

		expect(alias).toMatchObject({ serviceTier: "priority", upstreamModelId: "test-alias-model" });
	});

	test("reports no tier fields for the base model", async () => {
		const models = await client.getAvailableModels();
		const base = models.find((candidate) => candidate.id === "test-alias-model");

		expect(base).toBeDefined();
		expect(base).not.toHaveProperty("serviceTier");
		expect(base).not.toHaveProperty("upstreamModelId");
	});
});
