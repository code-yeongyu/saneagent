import { inspect } from "node:util";
import { assertCellLive } from "./cell-run-context.js";

// parallel() lets every thunk settle. When any failed, one ParallelError lists each item's outcome in input order and
// keeps the settled results on `error.results`, so finished work is never lost to a sibling's failure (senpi#8026).
const PREVIEW_CHARS = 120;
const FAILURE_CHARS = 2_000;

export class ParallelError extends Error {
	constructor(results) {
		const failed = results.filter((result) => result.status === "rejected");
		super([`parallel(): ${failed.length} of ${results.length} thunks failed`, ...results.map(describeOutcome)].join("\n"));
		this.name = "ParallelError";
		this.results = results;
		const first = failed[0].reason;
		this.cause = first;
		// The lowest-index failure's machine code (a permission refusal, a kernel-tool denial) still reaches the host.
		if (typeof first?.code === "string") this.code = first.code;
		if (first?.rule !== undefined) this.rule = first.rule;
		if (first?.details !== undefined) this.details = first.details;
	}
}

export async function settleParallel(thunks, width) {
	const list = Array.from(thunks ?? []);
	if (list.length === 0) return [];
	const workerCount = Math.min(Math.max(1, width), list.length);
	const results = new Array(list.length);
	let next = 0;
	const worker = async () => {
		while (next < list.length) {
			const index = next;
			next += 1;
			try {
				const thunk = list[index];
				if (typeof thunk !== "function") throw new TypeError("parallel() expects an iterable of functions");
				results[index] = { status: "fulfilled", value: await thunk(index) };
			} catch (reason) {
				results[index] = { status: "rejected", reason };
			}
		}
	};
	await Promise.all(Array.from({ length: workerCount }, worker));
	if (!results.some((result) => result.status === "rejected")) return results.map((result) => result.value);
	// A stopped cell ends with its interruption, not with an aggregate of the thunks it cut short.
	assertCellLive();
	throw new ParallelError(results);
}

function describeOutcome(result, index) {
	if (result.status === "fulfilled") return `[${index}] ok: ${preview(result.value)}`;
	return `[${index}] failed: ${indent(clip(failureText(result.reason), FAILURE_CHARS))}`;
}

function preview(value) {
	const text = typeof value === "string" ? JSON.stringify(value) : inspect(value, { colors: false, depth: 2, breakLength: Number.POSITIVE_INFINITY });
	return clip(text.replace(/\s*\n\s*/g, " "), PREVIEW_CHARS);
}

function failureText(reason) {
	if (!(reason instanceof Error)) return inspect(reason, { colors: false, depth: 2 });
	return reason.name && reason.name !== "Error" ? `${reason.name}: ${reason.message}` : reason.message;
}

function indent(text) {
	return text.replaceAll("\n", "\n    ");
}

function clip(text, max) {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}
