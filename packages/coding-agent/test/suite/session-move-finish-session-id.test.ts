/**
 * senpi#3680 item 1: finishing a move names the session by the plain id both sealing paths validated, never by an
 * empty stand-in. A file sealed by a release that named no session (an older engine's) whose header id is blank is
 * refused before anything is written.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MoveBundleInvalidError } from "../../src/core/session-move/bundle.ts";
import { finishMove } from "../../src/core/session-move/finish.ts";
import { SESSION_RELEASED } from "../../src/core/session-move/ownership.ts";
import { customTypes, MOVE, setup } from "./session-move-fixture.ts";

function blankHeaderUnderLegacyRelease(file: string): void {
	const lines = readFileSync(file, "utf8").split("\n");
	const rewritten = lines.map((line, index) => {
		if (!line) return line;
		const entry = JSON.parse(line) as { type: string; customType?: string; data?: Record<string, unknown> };
		if (index === 0) return JSON.stringify({ ...entry, id: "" });
		if (entry.customType !== SESSION_RELEASED || !entry.data) return line;
		const { session_id: _legacy, ...data } = entry.data;
		return JSON.stringify({ ...entry, data });
	});
	writeFileSync(file, rewritten.join("\n"));
}

describe("finishMove names the session by its validated id (senpi#3680)", () => {
	for (const answer of [{ state: "accepted" }, { state: "declined", reason: "no_record" }] as const) {
		it(`#given a legacy-sealed file with a blank header id #when the answer is ${answer.state} #then it refuses and writes nothing`, async () => {
			const { source, bundleDir } = await setup();
			blankHeaderUnderLegacyRelease(source);
			const before = readFileSync(source, "utf8");

			await expect(finishMove({ sessionFile: source, bundleDir, moveId: MOVE, answer })).rejects.toBeInstanceOf(
				MoveBundleInvalidError,
			);

			expect(readFileSync(source, "utf8")).toBe(before);
			expect(customTypes(source).at(-1)).toBe(SESSION_RELEASED);
		});
	}
});
