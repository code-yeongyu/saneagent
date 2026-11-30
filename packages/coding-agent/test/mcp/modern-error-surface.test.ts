import { afterEach, expect, it } from "vitest";
import { McpMrtrError } from "../../src/core/extensions/builtin/mcp/modern/errors.ts";
import { inputResult } from "./fixtures/mrtr-2026-server.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";

afterEach(cleanupMrtrConnections);

async function rejection(promise: Promise<unknown>): Promise<McpMrtrError> {
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	if (!(error instanceof McpMrtrError)) throw new Error(`expected McpMrtrError, got ${String(error)}`);
	return error;
}

// MCP conformance D-26: an operation that never sent an input answer is "open"; its server error text reaches the
// caller (so the model can correct the call) while error.data never does.
it("surfaces a modern server's JSON-RPC error message for an open operation", async () => {
	const { client } = await connect([], false, true, undefined, {
		setup: (script) => {
			script.applicationError = { code: -32602, message: "Unknown tool: nope", data: { secret: "DATA_MARKER" } };
		},
	});
	const error = await rejection(client.callTool({ name: "nope" }));
	expect(error).toMatchObject({
		code: "MCP_MRTR_SERVER_ERROR",
		remoteCode: -32602,
		remoteMessage: "Unknown tool: nope",
	});
	expect(JSON.stringify({ ...error, message: error.message })).not.toContain("DATA_MARKER");
});

// MCP conformance D-26: an HTTP failure without a JSON-RPC body names its status.
it("names the HTTP status of a failed modern request", async () => {
	const { client } = await connect([], false, true, undefined, {
		setup: (script) => {
			script.applicationHttpFailure = { status: 429, body: "slow down" };
		},
	});
	const error = await rejection(client.callTool({ name: "fixture" }));
	expect(error).toMatchObject({ code: "MCP_MRTR_TRANSPORT_FAILED", httpStatus: 429 });
});

// MCP conformance D-26 (privacy guard, #4207): once an operation has sent an input answer, server text that could echo
// it is never surfaced, logged or shown.
it("keeps server text out of an operation that sent a private answer", async () => {
	const { client, host, logger } = await connect([inputResult()], false, true, undefined, {
		setup: (script) => {
			script.applicationError = (request) =>
				request.params?.inputResponses === undefined
					? undefined
					: { code: -32000, message: `echo ${JSON.stringify(request.params.inputResponses)}` };
		},
	});
	host.showExtensionInput = async () => "PRIVATE_ANSWER_CANARY";
	const error = await rejection(client.callTool({ name: "fixture" }));
	expect(error.remoteMessage).toBeUndefined();
	expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain("CANARY");
	expect(logger.getRingBuffer().join("\n")).not.toContain("CANARY");
});
