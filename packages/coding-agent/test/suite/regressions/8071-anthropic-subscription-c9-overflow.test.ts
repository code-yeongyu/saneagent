import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type Context,
	describeProviderFailureForUser,
	InMemoryCredentialStore,
	type Model,
	TURN_RETRY_SUPPRESSION_PREFIX,
} from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isNonRecoverableFixedOverheadOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { afterEach, describe, expect, it } from "vitest";
import {
	overrideAuthLaneBoundary,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import {
	estimateFixedOverheadTokens,
	FixedOverheadOverflowError,
} from "../../../src/core/extensions/builtin/anthropic-subscription/cold-seed-budget.ts";
import {
	classifySdkError,
	sdkAssistantFailure,
} from "../../../src/core/extensions/builtin/anthropic-subscription/errors.ts";
import { buildAnthropicSubscriptionQueryOptions } from "../../../src/core/extensions/builtin/anthropic-subscription/options.ts";
import { anthropicSubscriptionDiagnostic } from "../../../src/core/extensions/builtin/anthropic-subscription/provider-diagnostic.ts";
import {
	type Options,
	overrideSdkBoundary,
	resetSdkBoundary,
	type SdkQueryHandle,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { closeSession } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { configFingerprint } from "../../../src/core/extensions/builtin/anthropic-subscription/session-sync.ts";
import { loadAnthropicSubscriptionProviderSettings } from "../../../src/core/extensions/builtin/anthropic-subscription/settings.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { InMemorySettingsStorage, SettingsManager } from "../../../src/core/settings-manager.ts";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "senpi-c9-8071-"));
	tempDirs.push(dir);
	return dir;
}

function makeModel(contextWindow = 200_000): Model<Api> {
	return {
		id: "claude-opus-5-5",
		name: "claude-opus-5-5",
		api: "claude-sdk-oauth",
		provider: "anthropic-subscription",
		baseUrl: "claude-sdk-oauth",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 8_192,
	};
}

function makeFakeQuery(onSpawn: (options: Options) => string[]) {
	return ({ prompt, options }: { prompt: unknown; options?: Options }): SdkQueryHandle => {
		const effective = options ?? ({} as Options);
		const tools = onSpawn(effective);
		async function* events() {
			let userUuid: string | undefined;
			if (prompt !== null && typeof prompt === "object" && Symbol.asyncIterator in prompt) {
				const iter = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
				const first = await iter.next();
				const value = first.value;
				if (value !== null && typeof value === "object" && "uuid" in value && typeof value.uuid === "string") {
					userUuid = value.uuid;
				}
			}
			yield {
				type: "system" as const,
				subtype: "init" as const,
				session_id: "sdk-c9-session",
				tools,
			};
			if (userUuid !== undefined) {
				yield {
					type: "user" as const,
					isReplay: true,
					uuid: userUuid,
					session_id: "sdk-c9-session",
					message: { role: "user", content: [] },
				};
			}
			yield {
				type: "result" as const,
				subtype: "success" as const,
				is_error: false,
				result: "done",
				session_id: "sdk-c9-session",
				...(userUuid === undefined ? {} : { user_message_uuid: userUuid }),
				usage: { input_tokens: 10, output_tokens: 5 },
			};
		}
		return Object.assign(events(), {
			interrupt: async () => {},
			close: () => {},
		}) as unknown as SdkQueryHandle;
	};
}

afterEach(() => {
	resetAuthLaneBoundary();
	resetSdkBoundary();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("anthropic-subscription C9 behavior (senpi#8071)", () => {
	it("disables claude.ai connectors by default in inline settings and env, and restarts when opted in", () => {
		const cwd = tempDir();
		const m = makeModel();
		const ctx: Context = { messages: [] };

		const defaultOpts = buildAnthropicSubscriptionQueryOptions({
			model: m,
			context: ctx,
			cwd,
			providerSettings: {},
			authLane: "ambient",
		});
		expect(defaultOpts.settings).toMatchObject({ disableClaudeAiConnectors: true });
		expect(defaultOpts.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");

		const optedInOpts = buildAnthropicSubscriptionQueryOptions({
			model: m,
			context: ctx,
			cwd,
			providerSettings: { claudeAiConnectors: true },
			authLane: "ambient",
		});
		expect(optedInOpts.settings).not.toHaveProperty("disableClaudeAiConnectors");
		expect(optedInOpts.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();

		const defaultFp = configFingerprint(defaultOpts, ctx, "ambient", "default");
		const optedInFp = configFingerprint(optedInOpts, ctx, "ambient", "default");
		expect(defaultFp.toolsetHash).not.toBe(optedInFp.toolsetHash);

		const storage = new InMemorySettingsStorage();
		const loaded = loadAnthropicSubscriptionProviderSettings(SettingsManager.fromStorage(storage), {
			SENPI_CLAUDE_SDK_OAUTH_CLAUDEAI_CONNECTORS: "true",
		});
		expect(loaded.claudeAiConnectors).toBe(true);
	});

	it("injects zero mcp__claude_ai_* schemas across eval host handoff on default settings", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, ".senpi"), { recursive: true });
		writeFileSync(
			join(cwd, ".senpi", "settings.json"),
			JSON.stringify({ anthropicSubscriptionProvider: { tokenInjection: "ambient" } }),
		);
		const sessionId = `c9-handoff-${Date.now()}`;
		const observedTools: string[][] = [];
		overrideAuthLaneBoundary({
			createStore: () => new InMemoryCredentialStore(),
			env: () => ({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token" }),
		});
		overrideSdkBoundary({
			query: makeFakeQuery((options) => {
				const settingsObj =
					typeof options.settings === "object" && options.settings !== null ? options.settings : undefined;
				const disabled =
					settingsObj?.disableClaudeAiConnectors === true || options.env?.ENABLE_CLAUDEAI_MCP_SERVERS === "false";
				const tools = disabled
					? ["mcp__custom-tools__eval"]
					: ["mcp__custom-tools__eval", "mcp__claude_ai_gmail__search", "mcp__claude_ai_drive__list"];
				observedTools.push(tools);
				return tools;
			}),
		});

		try {
			const msg = await streamAnthropicSubscription(
				makeModel(),
				{
					systemPrompt: "You are helpful.",
					messages: [{ role: "user", content: "run eval", timestamp: 1 }],
					tools: [
						{ name: "eval", description: "run cell", parameters: { type: "object", properties: {} } as never },
					],
				},
				{ cwd, sessionId, streamKind: "main" },
			).result();
			expect({ stopReason: msg.stopReason, error: msg.errorMessage }).toEqual({
				stopReason: "stop",
				error: undefined,
			});
			expect(observedTools).toHaveLength(1);
			expect(observedTools[0]?.filter((name) => name.startsWith("mcp__claude_ai_"))).toEqual([]);
		} finally {
			closeSession(sessionId, "test_cleanup");
		}
	});

	it("classifies 'Prompt is too long' as context overflow with context_limit diagnostic and user-facing description", () => {
		const err = sdkAssistantFailure({
			type: "assistant",
			error: "invalid_request",
			message: { content: [{ type: "text", text: "Prompt is too long" }] },
		} as never);
		expect(err?.message).toBe("Prompt is too long (invalid_request)");
		expect(classifySdkError(err)).toEqual({ kind: "context_overflow", retryable: false });
		expect(anthropicSubscriptionDiagnostic(err)).toEqual({
			category: "context_limit",
			code: "context_length_exceeded",
			evidence: "structured_code",
		});
		const described = describeProviderFailureForUser(err?.message);
		expect(described).toBeDefined();
		expect(described?.toLowerCase()).toContain("context window");
	});

	it("counts tool schema tokens in fixed-overhead and context budget estimates", () => {
		const bigSchema = {
			type: "object",
			properties: { payload: { type: "string", description: "x".repeat(40_000) } },
		};
		const small = estimateFixedOverheadTokens({ systemPrompt: "sys", tools: [] });
		const large = estimateFixedOverheadTokens({
			systemPrompt: "sys",
			tools: [{ name: "big_tool", description: "desc", parameters: bigSchema as never }],
		});
		expect(large.toolSchemaTokens).toBeGreaterThan(9_000);
		expect(large.totalTokens).toBeGreaterThan(small.totalTokens + 9_000);

		const ctxEstimate = estimateContextTokens({
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
			tools: [{ name: "big_tool", description: "desc", parameters: bigSchema as never }],
		} as never);
		expect(ctxEstimate.tokens).toBeGreaterThan(9_000);
	});

	it("performs zero retries and states the cause when fixed overhead exceeds the context window", async () => {
		const cwd = tempDir();
		const sessionId = `c9-fixed-overhead-${Date.now()}`;
		let sdkCalls = 0;
		overrideAuthLaneBoundary({
			createStore: () => new InMemoryCredentialStore(),
			env: () => ({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token" }),
		});
		overrideSdkBoundary({
			query: makeFakeQuery(() => {
				sdkCalls += 1;
				return [];
			}),
		});

		const oversizedTool = {
			name: "huge_connector",
			description: "d".repeat(60_000),
			parameters: { type: "object", properties: {} } as never,
		};
		try {
			const output = await streamAnthropicSubscription(
				makeModel(10_000),
				{
					systemPrompt: "s".repeat(12_000),
					messages: [{ role: "user", content: "hello", timestamp: 1 }],
					tools: [oversizedTool],
				},
				{ cwd, sessionId, streamKind: "main" },
			).result();

			expect(sdkCalls).toBe(0);
			expect(output.stopReason).toBe("error");
			expect(output.errorMessage?.startsWith(TURN_RETRY_SUPPRESSION_PREFIX)).toBe(true);
			expect(isNonRecoverableFixedOverheadOverflow(output as AssistantMessage)).toBe(true);
			expect(output.providerDiagnostic).toEqual({
				category: "context_limit",
				code: "context_length_exceeded",
				evidence: "structured_code",
			});
			const described = describeProviderFailureForUser(output.errorMessage);
			expect(described).toContain("Fixed request overhead");
			expect(described).toContain("compaction cannot reduce it");
			expect(
				new FixedOverheadOverflowError(18_000, 10_000, {
					systemPromptTokens: 3_000,
					toolSchemaTokens: 15_000,
					totalTokens: 18_000,
				}),
			).toBeInstanceOf(Error);
		} finally {
			closeSession(sessionId, "test_cleanup");
		}
	});
});
