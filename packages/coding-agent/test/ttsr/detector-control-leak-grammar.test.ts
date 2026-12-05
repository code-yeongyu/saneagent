import { describe, expect, it } from "vitest";
import { createControlLeakDetector } from "../../src/core/extensions/builtin/ttsr/detectors/control-leak.ts";
import {
	bracket,
	CONTROL_LEAK_CTX,
	ctrl,
	expectLeakMatchEverywhere,
	expectNoLeakMatchEverywhere,
	PLAIN_PROSE_PREFIX,
	runSplitMatrix,
	sgml,
} from "./control-leak-helpers.ts";

function joined(token: string, count: number, separator: string): string {
	return Array.from({ length: count }, () => token).join(separator);
}

function normalRun(token: string, count: number) {
	return runSplitMatrix(`${PLAIN_PROSE_PREFIX} ${joined(token, count, " ")}`, [token]);
}

describe("structural grammar acceptance", () => {
	it.each([
		["CTRL name at maximum length 32", ctrl(`a${"b".repeat(31)}`), `ctrl:a${"b".repeat(31)}`],
		["SGML tokenizer special token (longest known name)", sgml("start_of_image"), "sgml:start_of_image"],
		["BRACKET name at maximum length 16", bracket(`A${"B".repeat(15)}`), `bracket:A${"B".repeat(15)}`],
		["BRACKET name at minimum length 2", bracket("AB"), "bracket:AB"],
		["name with underscores and digits after the first letter", ctrl("a_1b_2"), "ctrl:a_1b_2"],
	])("%s is valid and fires", (_name, token, tokenId) => {
		expectLeakMatchEverywhere(normalRun(token, 4), {
			tokenId,
			occurrences: 4,
			context: "normal",
			anomalyStartOffset: PLAIN_PROSE_PREFIX.length + 1,
		});
	});

	it("SGML name that is not a tokenizer special token is markup and stays silent (omo#10789)", () => {
		expectNoLeakMatchEverywhere(normalRun(sgml(`a${"b".repeat(15)}`), 4));
	});
});

describe("structural grammar rejection", () => {
	it.each([
		["CTRL name of length 33", ctrl(`a${"b".repeat(32)}`)],
		["SGML name of length 17", sgml(`a${"b".repeat(16)}`)],
		["BRACKET name of length 17", bracket(`A${"B".repeat(16)}`)],
		["BRACKET name of length 1", bracket("A")],
		["digit-first CTRL name", ctrl("1abc")],
		["hyphen inside CTRL name", ctrl("ab-cd")],
		["dot inside SGML name", sgml("ab.cd")],
		["lowercase BRACKET name", bracket("Sep")],
		["space after the opening angle", `${String.fromCharCode(60)} s${String.fromCharCode(62)}`],
	])("%s is rejected", (_name, token) => {
		expectNoLeakMatchEverywhere(normalRun(token, 5));
	});

	it("empty names are rejected for every family", () => {
		const tokens = [ctrl(""), sgml(""), sgml("/"), bracket("")];
		const fixture = `${PLAIN_PROSE_PREFIX} ${joined(tokens.join(" "), 5, " ")}`;
		expectNoLeakMatchEverywhere(runSplitMatrix(fixture, tokens));
	});

	it("name matching is case-sensitive across occurrences", () => {
		const lower = ctrl("Sep");
		const upper = ctrl("sEp");
		const pair = `${lower} ${upper}`;
		const fixture = Array.from({ length: 4 }, () => pair).join(" ");
		expectNoLeakMatchEverywhere(runSplitMatrix(fixture, [lower, upper]));
	});

	it("SGML slash and non-slash variants are distinct tokens", () => {
		const open = sgml("s");
		const close = sgml("/s");
		const pair = `${open} ${close}`;
		const fixture = Array.from({ length: 4 }, () => pair).join(" ");
		expectNoLeakMatchEverywhere(runSplitMatrix(fixture, [open, close]));
	});

	it("flush on an unclosed candidate returns null", () => {
		const detector = createControlLeakDetector();
		const state = detector.createState();
		const partial = `${String.fromCharCode(60)}${String.fromCharCode(124)}sep`;
		expect(detector.checkDelta(state, partial, CONTROL_LEAK_CTX)).toBeNull();
		expect(detector.flush === undefined ? null : detector.flush(state, CONTROL_LEAK_CTX)).toBeNull();
	});
});

describe("scalar offsets", () => {
	it("wide scalars before the run keep anomaly offsets in UTF-16 units", () => {
		const token = ctrl("sep");
		const fixture = `\u{1F30A} ${joined(token, 4, " ")}`;
		expectLeakMatchEverywhere(runSplitMatrix(fixture, [token]), {
			tokenId: "ctrl:sep",
			occurrences: 4,
			context: "normal",
			anomalyStartOffset: 3,
		});
	});
});
