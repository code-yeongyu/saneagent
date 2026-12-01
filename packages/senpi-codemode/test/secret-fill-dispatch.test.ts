import type { SecretFillRequest, SecretFillResolution } from "@code-yeongyu/senpi";
import { describe, expect, it } from "vitest";
import { RESERVED_SECRET_FILL_TOOL } from "../src/bridge/reserved.ts";
import { type ReservedDispatchContext, runReservedTool } from "../src/bridges/reserved-dispatch.ts";

// senpi#7945 bridge contract: the JS kernel's __secret_fill__ call reaches the session resolver with the cell's
// signal, refuses a malformed request, and answers unavailable on a route that carries no resolver.

type Resolve = NonNullable<ReservedDispatchContext["resolveSecretForFill"]>;

function fill(args: unknown, resolveSecretForFill?: Resolve, signal?: AbortSignal): Promise<unknown> {
	return runReservedTool(RESERVED_SECRET_FILL_TOOL, {
		callId: "call",
		args,
		executeTool: () => Promise.reject(new Error("no tools")),
		taskToolName: "task",
		taskOutputToolName: "task_output",
		listTools: undefined,
		signal,
		emitStatus: () => {},
		marshalToolResult: () => ({ text: "", hasError: false }),
		...(resolveSecretForFill === undefined ? {} : { resolveSecretForFill }),
	});
}

describe("__secret_fill__ dispatch (senpi#7945)", () => {
	it("hands the reference, the origin and the cell's signal to the session resolver and returns its answer", async () => {
		const seen: Array<{ request: SecretFillRequest; signal: AbortSignal | undefined }> = [];
		const answer: SecretFillResolution = { ok: false, code: "origin_mismatch" };
		const signal = new AbortController().signal;
		const resolve: Resolve = async (request, callSignal) => {
			seen.push({ request, signal: callSignal });
			return answer;
		};

		await expect(fill({ ref: "test://code/1", origin: "https://a.example" }, resolve, signal)).resolves.toEqual(
			answer,
		);
		expect(seen).toEqual([{ request: { ref: "test://code/1", origin: "https://a.example" }, signal }]);
	});

	it("answers unavailable on a route without a resolver", async () => {
		await expect(fill({ ref: "test://code/1", origin: "https://a.example" })).resolves.toEqual({
			ok: false,
			code: "unavailable",
		});
	});

	it.each([
		[{ origin: "https://a.example" }, "ref"],
		[{ ref: "test://code/1", origin: 7 }, "origin"],
		[null, "ref"],
	])("refuses %j without asking the resolver", async (args, field) => {
		const resolve: Resolve = () => Promise.reject(new Error("must not be asked"));
		await expect(fill(args, resolve)).rejects.toThrow(`needs a string ${field}`);
	});
});
