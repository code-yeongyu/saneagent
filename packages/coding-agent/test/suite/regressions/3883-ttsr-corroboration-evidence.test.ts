/**
 * senpi#3883: a collapse is promoted to a control-token leak only by genuine, unquoted control evidence, and the
 * promotion is decided at the collapse event, so the same text gets the same owner however the stream is split.
 */
import { describe, expect, it } from "vitest";
import type { TtsrManager } from "../../../src/core/extensions/builtin/ttsr/manager.ts";
import type { DetectionResolution } from "../../../src/core/extensions/builtin/ttsr/types.ts";
import { StreamWatcher } from "../../../src/core/extensions/builtin/ttsr/watch.ts";
import { bracket, ctrl } from "../../ttsr/control-leak-helpers.ts";

const PREFIX = "The rendering ends here: ";
const FENCE = "`".repeat(3);
const rulesOff = { resetBuffers() {}, checkDelta: () => [] } satisfies Pick<TtsrManager, "resetBuffers" | "checkDelta">;

type Outcome = Pick<DetectionResolution, "owner" | "observedRules" | "remediation"> & {
	readonly anomalyStartOffset: number;
	readonly garbageStartOffset: number;
};

function watch(chunks: readonly string[]): Outcome | null {
	const watcher = new StreamWatcher(rulesOff as unknown as TtsrManager, []);
	for (const delta of chunks) {
		const resolution = watcher.handleDelta("text", "fixture", delta, 1).resolution;
		if (resolution !== null) {
			return {
				owner: resolution.owner,
				observedRules: resolution.observedRules,
				remediation: resolution.remediation,
				anomalyStartOffset: resolution.match.anomalyStartOffset,
				garbageStartOffset: resolution.match.garbageStartOffset,
			};
		}
	}
	return null;
}

function chunked(text: string, size: number): string[] {
	const chunks: string[] = [];
	for (let start = 0; start < text.length; start += size) chunks.push(text.slice(start, start + size));
	return chunks;
}

function splits(text: string, everyTwoWaySplit: boolean): Array<readonly [string, string[]]> {
	const result: Array<readonly [string, string[]]> = [
		["whole", [text]],
		["chars", chunked(text, 1)],
		["7", chunked(text, 7)],
		["64", chunked(text, 64)],
	];
	if (everyTwoWaySplit) {
		for (let cut = 1; cut < text.length; cut += 1) result.push([`cut ${cut}`, [text.slice(0, cut), text.slice(cut)]]);
	}
	return result;
}

function expectSameOutcomeEverywhere(text: string, owner: DetectionResolution["owner"], everyTwoWaySplit = true): void {
	const [first, ...rest] = splits(text, everyTwoWaySplit).map(([label, chunks]) => [label, watch(chunks)] as const);
	expect(first?.[1]?.owner, first?.[0]).toBe(owner);
	for (const [label, outcome] of rest) expect(outcome, label).toEqual(first?.[1]);
}

describe("senpi#3883 collapse corroboration", () => {
	it("a lone bracket label before a collapse does not make it a control-token leak", () => {
		expectSameOutcomeEverywhere(`${PREFIX}${bracket("MASK")}${"!".repeat(256)}`, "collapse-repetition");
	});

	it("a control token quoted in a code fence does not corroborate the collapse that follows it", () => {
		expectSameOutcomeEverywhere(`${FENCE}\n${ctrl("close")}\n${"!".repeat(300)}\n${FENCE}`, "collapse-repetition");
	});

	it("a genuine unquoted control token still corroborates the collapse right after it", () => {
		expectSameOutcomeEverywhere(`${PREFIX}${ctrl("close")}${"!".repeat(256)}`, "control-token-leak");
	});

	it("evidence age is measured at the collapse event, not at the end of the delta carrying it", () => {
		// The collapse fires 256 characters after the token, well inside the 2048-character evidence lifetime; the
		// whole delta ends past it, so judging at the end of the delta would turn the leak into a plain collapse.
		expectSameOutcomeEverywhere(`${PREFIX}${ctrl("close")}${"!".repeat(2300)}`, "control-token-leak", false);
	});

	it("a later control token in the same delta does not replace the evidence the collapse saw", () => {
		const text = `${PREFIX}${ctrl("close")}${"!".repeat(256)} then ${bracket("PAD")} tail`;
		expectSameOutcomeEverywhere(text, "control-token-leak");
	});

	it("a direct control-token run after the collapse does not take over the collapse", () => {
		const text = `${PREFIX}${bracket("MASK")}${"!".repeat(256)} then ${ctrl("close").repeat(4)}`;
		expectSameOutcomeEverywhere(text, "collapse-repetition");
	});

	it("a collapse after a direct control-token run is not reported beside it", () => {
		const text = `${PREFIX}${ctrl("close").repeat(4)} then ${"!".repeat(256)}`;
		expectSameOutcomeEverywhere(text, "control-token-leak");
	});
});
