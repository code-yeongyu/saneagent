import assert from "node:assert";
import { describe, it } from "node:test";
import { shiftedBlockCheck } from "../src/viewport-shift.ts";

function recordingReads(lines: readonly string[]): { lines: readonly string[]; read: Set<number> } {
	const read = new Set<number>();
	const recorded = new Proxy(lines, {
		get(target, property, receiver) {
			if (typeof property === "string" && /^\d+$/.test(property)) read.add(Number(property));
			return Reflect.get(target, property, receiver);
		},
	});
	return { lines: recorded, read };
}

describe("shiftedBlockCheck cost (#3669)", () => {
	it("does not read the scrollback when every row above the viewport is unchanged", () => {
		// A plain streaming append under a tall scrollback whose rows around the viewport top all match (blank lines).
		const prevViewportTop = 5_000;
		const height = 20;
		const before = Array.from({ length: prevViewportTop + height }, () => "");
		const after = [...before, "appended"];
		const previous = recordingReads(before);
		const check = shiftedBlockCheck(previous.lines, after, prevViewportTop, prevViewportTop, 1);

		assert.strictEqual(check(1), false, "an append is not an insertion above the viewport");
		const lowest = Math.min(...previous.read);
		assert.ok(lowest >= prevViewportTop - 1, `read previous row ${lowest}, below the shifted rows`);
	});
});
