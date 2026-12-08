// C5.c (S26b): a dialog an extension raises on a hand while it runs a call (select, confirm, input: a permission prompt,
// an MCP elicitation, a sign-in code) becomes a pending dialog of the session that owns the call. Whoever answers it
// there first (the attached client, another session or agent over RPC) settles it, the answer reaches the hand, and every
// later answer is refused. The hand's timeout and abort settle it with the dialog's default.
import { afterEach, describe, expect, it } from "vitest";
import { asked, cleanupSplits, split } from "./remote-dialog-fixture.ts";

afterEach(cleanupSplits);

const ANSWERS = {
	select: { value: "allow", text: 'select="allow"' },
	confirm: { confirmed: true, text: "confirm=true" },
	input: { value: "AB12-CD34", text: 'input="AB12-CD34"' },
} as const;

describe("C5.c: a hand's dialog is answered where the session runs (S26b)", () => {
	it.each(Object.keys(ANSWERS) as (keyof typeof ANSWERS)[])(
		"%s raised on the hand reaches the session once, and its answer reaches the hand",
		async (kind) => {
			const run = await split([["ask", { kind }]]);

			const frame = await run.raised(kind);
			const { text, ...answer } = ANSWERS[kind];
			expect(run.respond({ type: "extension_ui_response", id: frame.id, ...answer } as never)).toBe(true);

			expect(await run.results).toEqual([`${text} hasUI=true`]);
			expect(run.frames.filter((candidate) => candidate.method === kind)).toHaveLength(1);
		},
	);

	it.each([
		["the client first", "client"],
		["another agent first", "agent"],
	] as const)("with %s, the first answer settles the dialog and the later one is refused", async (_order, first) => {
		const run = await split([["ask", { kind: "input" }]]);
		const frame = await run.raised("input");
		const answers = { client: "from-client", agent: "from-agent" };
		const second = first === "client" ? "agent" : "client";

		const won = run.respond({ type: "extension_ui_response", id: frame.id, value: answers[first] });
		const lost = run.respond({ type: "extension_ui_response", id: frame.id, value: answers[second] });

		expect([won, lost]).toEqual([true, false]);
		expect(await run.results).toEqual([`input="${answers[first]}" hasUI=true`]);
	});

	it("the hand's timeout settles the dialog with its default, and a later answer is refused", async () => {
		const run = await split([["ask", { kind: "confirm", timeout: 200 }]]);
		const frame = await run.raised("confirm");

		const results = await run.results;

		expect(results).toEqual(["confirm=false hasUI=true"]);
		expect(run.respond({ type: "extension_ui_response", id: frame.id, confirmed: true })).toBe(false);
	});

	it("a session that serves no dialogs leaves them on the hand's own UI, as before", async () => {
		const run = await split([["ask", { kind: "confirm" }]], { serves: false });

		expect(await run.results).toEqual(["confirm=false hasUI=false"]);
		expect(run.frames.filter((frame) => frame.method === "confirm")).toEqual([]);
	});

	it("SC-C5(iv): a permission prompt on the hand is answered where the session runs, and the approved call runs", async () => {
		const run = await split([["bash", { command: "echo hand-ran" }]], { serves: true }, [
			"--permission-preset",
			"ask",
		]);

		const prompt = await run.raised("select");
		expect(prompt).toMatchObject({ method: "select", toolCallId: "call-0" });
		if (prompt.method !== "select") throw new Error("the permission prompt is a select");
		expect(prompt.title).toContain("Permission required: bash");
		expect(run.respond({ type: "extension_ui_response", id: prompt.id, value: "Allow once" })).toBe(true);

		const [result] = await run.results;
		expect(result).toContain("hand-ran");
	});

	it("a hand chosen through the engine's hand selection asks its dialogs where the session runs", async () => {
		const run = await split([["ask", { kind: "confirm" }]], { serves: true }, [], { selected: true });

		const frame = await asked(run, "confirm");
		expect(run.respond({ type: "extension_ui_response", id: frame.id, confirmed: true })).toBe(true);

		expect(await run.results).toEqual(["confirm=true hasUI=true"]);
	});

	it("a hand with a wake route to the loop still has a UI while the session answers its dialogs", async () => {
		const run = await split([["ask", { kind: "confirm" }]], { serves: true }, [], { wakes: true });

		const frame = await asked(run, "confirm");
		expect(run.respond({ type: "extension_ui_response", id: frame.id, confirmed: true })).toBe(true);

		expect(await run.results).toEqual(["confirm=true hasUI=true"]);
	});

	it("a selected hand with a wake route asks its permission prompt where the session runs", async () => {
		const run = await split(
			[["bash", { command: "echo hand-ran" }]],
			{ serves: true },
			["--permission-preset", "ask"],
			{
				selected: true,
				wakes: true,
			},
		);

		const prompt = await asked(run, "select");
		expect(prompt).toMatchObject({ method: "select", toolCallId: "call-0" });
		expect(run.respond({ type: "extension_ui_response", id: prompt.id, value: "Allow once" })).toBe(true);

		const [result] = await run.results;
		expect(result).toContain("hand-ran");
	});

	it("SC-C5(iv): a denial answered where the session runs blocks the call on the hand", async () => {
		const run = await split([["bash", { command: "echo hand-ran" }]], { serves: true }, [
			"--permission-preset",
			"ask",
		]);

		const prompt = await run.raised("select");
		expect(run.respond({ type: "extension_ui_response", id: prompt.id, value: "Deny" })).toBe(true);

		const [result] = await run.results;
		expect(result).not.toContain("hand-ran");
	});
});
