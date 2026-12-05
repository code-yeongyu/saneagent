import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, describeProviderFailureForUser, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	FixedOverheadOverflowError,
	fixedOverheadOverflow,
} from "../../../src/core/extensions/builtin/anthropic-subscription/cold-seed-budget.ts";
import {
	_resetLongContextForTesting,
	markLongContextRefused,
} from "../../../src/core/extensions/builtin/anthropic-subscription/long-context.ts";
import { createHarness, type Harness } from "../harness.ts";

function makeLegacyLongContextModel(): Model<Api> {
	return {
		id: "claude-opus-4-6",
		name: "claude-opus-4-6",
		api: "claude-sdk-oauth",
		provider: "anthropic-subscription",
		baseUrl: "claude-sdk-oauth",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8_192,
	};
}

describe("AgentSession fixed-overhead overflow and C9 review regressions (senpi#8071)", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		_resetLongContextForTesting();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("performs zero automatic compaction and zero retry attempts on a FixedOverheadOverflowError", async () => {
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 },
			},
		});
		harnesses.push(harness);

		let compactionStarts = 0;
		let retryStarts = 0;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") compactionStarts += 1;
			if (event.type === "auto_retry_start") retryStarts += 1;
		});

		const err = new FixedOverheadOverflowError(240_000, 200_000, {
			systemPromptTokens: 40_000,
			toolSchemaTokens: 200_000,
			totalTokens: 240_000,
		});
		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: err.message,
			}),
		]);

		await harness.session.prompt("hello");

		expect(harness.faux.getCallLog()).toHaveLength(1);
		expect(compactionStarts).toBe(0);
		expect(retryStarts).toBe(0);
	});

	it("preserves detailed provider token counts on prompt-too-long errors while describing bare Prompt is too long", () => {
		expect(describeProviderFailureForUser("prompt is too long: 213462 tokens > 200000 maximum")).toBeUndefined();
		expect(
			describeProviderFailureForUser("prompt too long; exceeded max context length by 1234 tokens"),
		).toBeUndefined();

		const bare = describeProviderFailureForUser("Prompt is too long (invalid_request)");
		expect(bare).toBeDefined();
		expect(bare).toContain("Prompt is too long (invalid_request)");
		expect(bare?.toLowerCase()).toContain("context window");
	});

	it("scales fixed-overhead addends with calibration and checks plannedContextWindow after 1M downgrade", () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-c9-lc-"));
		tempDirs.push(dir);
		_resetLongContextForTesting(join(dir, "long-context.json"));
		const model = makeLegacyLongContextModel();
		markLongContextRefused();
		const overflow = fixedOverheadOverflow(
			model,
			{
				systemPrompt: "s".repeat(200_000),
				tools: [
					{ name: "t", description: "d".repeat(240_000), parameters: { type: "object", properties: {} } as never },
				],
			},
			2,
		);
		expect(overflow).toBeInstanceOf(FixedOverheadOverflowError);
		expect(overflow?.contextWindow).toBe(200_000);
		expect(overflow?.estimatedTokens).toBe(
			(overflow?.breakdown.systemPromptTokens ?? 0) + (overflow?.breakdown.toolSchemaTokens ?? 0),
		);
		expect(overflow?.message).toContain(`system prompt ~${overflow?.breakdown.systemPromptTokens} tokens`);
		expect(overflow?.message).toContain(`tool schemas ~${overflow?.breakdown.toolSchemaTokens} tokens`);
		expect(overflow?.message).toContain(`= about ${overflow?.estimatedTokens} tokens`);
		expect(overflow?.message).toContain("(200000 tokens)");
	});
});
