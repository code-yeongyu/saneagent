import { describe, expect, it } from "vitest";
import { attempt, createLoopGuardHarness, isRecord } from "./loop-guard-test-harness.ts";

const discovery = "mcp_list_resources";
const scoped = { server: "context7" };
const unscoped = {};
// Six of each, with no exact period and no three consecutive identical calls.
const irregular = [
	scoped,
	unscoped,
	unscoped,
	scoped,
	scoped,
	unscoped,
	scoped,
	unscoped,
	scoped,
	unscoped,
	unscoped,
	scoped,
];

describe("loop-guard discovery escalation", () => {
	it.each([
		{ order: "alternating", calls: Array.from({ length: 6 }, () => [scoped, unscoped]).flat() },
		{ order: "irregular", calls: irregular },
	])("hard-stops sustained $order repeats, then holds continuation on recovery", async ({ calls }) => {
		const harness = createLoopGuardHarness();
		for (const [index, args] of calls.entries()) {
			expect(await attempt(harness, `warm-${index}`, discovery, args)).toBeUndefined();
		}
		expect(harness.actions).toEqual([]);
		for (const [index, args] of [unscoped, scoped, unscoped].entries()) {
			const result = await attempt(harness, `repeat-${index}`, discovery, args);
			expect(result).toMatchObject({ block: true, terminate: false });
			expect(isRecord(result) && result.reason).toMatch(/reuse/i);
		}
		expect(harness.actions).toEqual(["wake-source:1", "warning", "abort:system"]);
		await harness.fire("agent_settled", { type: "agent_settled" });
		await harness.fire("agent_start", { type: "agent_start" });
		await harness.fire("input", { type: "input", text: "extension recovery", source: "extension" });
		expect(await attempt(harness, "recovery", discovery, scoped)).toMatchObject({ block: true, terminate: false });
		await harness.fire("agent_settled", { type: "agent_settled" });
		expect(harness.actions).toEqual([
			"wake-source:1",
			"warning",
			"abort:system",
			"recovery-turn",
			"wake-source:0",
			"wake-source:1",
			"continuation-hold:1",
			"abort:system",
		]);
		await harness.fire("input", { type: "input", text: "try again", source: "interactive" });
		expect(harness.actions.slice(-2)).toEqual(["wake-source:0", "continuation-hold:0"]);
		expect(await attempt(harness, "fresh", discovery, scoped)).toBeUndefined();
	});

	it("does not retroactively veto the warning call when parallel preflights arrive out of order", async () => {
		const harness = createLoopGuardHarness();
		for (const [index, args] of irregular.slice(0, -1).entries()) {
			await attempt(harness, `warm-${index}`, discovery, args);
		}
		const batch = [
			["warning", scoped],
			["repeat", unscoped],
		] as const;
		for (const [toolCallId, args] of batch) {
			await harness.fire("tool_execution_start", {
				type: "tool_execution_start",
				toolCallId,
				toolName: discovery,
				args,
			});
		}
		const call = (toolCallId: string, input: Record<string, unknown>) =>
			harness.fire("tool_call", { type: "tool_call", toolCallId, toolName: discovery, input });
		expect(await call("uncorrelated", scoped)).toBeUndefined();
		expect(await call("repeat", unscoped)).toMatchObject({ block: true, terminate: false });
		expect(await call("warning", scoped)).toBeUndefined();
	});

	it("preserves identical escalation inside a discovery run that has only warned once", async () => {
		const harness = createLoopGuardHarness();
		for (const [index, args] of irregular.slice(0, 6).entries()) {
			await attempt(harness, `warm-${index}`, discovery, args);
		}
		for (let index = 0; index < 6; index++) {
			expect(await attempt(harness, `scoped-${index}`, discovery, scoped)).toBeUndefined();
		}
		expect(await attempt(harness, "repeat", discovery, scoped)).toMatchObject({ block: true, terminate: false });
	});

	it("allows a new server and does not carry the previous target's escalation into its discovery", async () => {
		const harness = createLoopGuardHarness();
		for (const [index, args] of irregular.entries()) {
			await attempt(harness, `warm-${index}`, discovery, args);
		}
		expect(await attempt(harness, "repeat", discovery, scoped)).toMatchObject({ block: true });
		expect(await attempt(harness, "new", discovery, { server: "another" })).toBeUndefined();
		expect(await attempt(harness, "unscoped", discovery, unscoped)).toBeUndefined();
		expect(await attempt(harness, "new-again", discovery, { server: "another" })).toBeUndefined();
	});

	it("keeps a sustained mixed-tool cycle advisory", async () => {
		const harness = createLoopGuardHarness();
		for (let index = 0; index < 24; index++) {
			expect(await attempt(harness, `scoped-${index}`, discovery, scoped)).toBeUndefined();
			expect(await attempt(harness, `read-${index}`, "read", { path: "doc" })).toBeUndefined();
			expect(await attempt(harness, `unscoped-${index}`, discovery, unscoped)).toBeUndefined();
		}
		expect(harness.customMessages.some(({ customType }) => customType === "loop-guard:notice")).toBe(true);
		expect(harness.actions).toEqual([]);
	});
});
