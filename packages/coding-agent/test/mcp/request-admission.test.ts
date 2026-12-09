import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { admitEveryRequest } from "../../src/core/extensions/builtin/mcp/request-admission.ts";

function gatedTransport() {
	let trusted = true;
	const wire: JSONRPCMessage[] = [];
	const transport: Transport = {
		async start() {},
		async close() {},
		async send(message) {
			wire.push(message);
		},
	};
	admitEveryRequest(transport, async () => {
		if (!trusted) throw new Error("the project is not trusted");
	});
	return {
		transport,
		wire,
		untrust: () => {
			trusted = false;
		},
		/** A message from the server, as the transport delivers it; settles once the gate has decided. */
		receive: async (message: JSONRPCMessage) => {
			transport.onmessage?.(message);
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	};
}

describe("admitEveryRequest", () => {
	it("refuses a request the client sends while refused, and sends nothing", async () => {
		const gate = gatedTransport();
		gate.untrust();
		const sent = await gate.transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" }).then(
			() => "sent",
			(error: unknown) => String(error),
		);
		expect({ sent, wire: gate.wire }).toEqual({ sent: "Error: the project is not trusted", wire: [] });
	});

	it("answers a server request with an error while refused, and hands it to no handler", async () => {
		const gate = gatedTransport();
		const handled: JSONRPCMessage[] = [];
		gate.transport.onmessage = (message) => handled.push(message);
		gate.untrust();
		await gate.receive({ jsonrpc: "2.0", id: 7, method: "elicitation/create", params: {} });
		await gate.receive({ jsonrpc: "2.0", method: "notifications/message", params: {} });
		expect({
			handled: handled.map((message) => ("method" in message ? message.method : "?")),
			wire: gate.wire,
		}).toEqual({
			handled: ["notifications/message"],
			wire: [{ jsonrpc: "2.0", id: 7, error: { code: -32600, message: "the project is not trusted" } }],
		});
	});

	it("replaces an answer to a server request with the refusal once refused", async () => {
		const gate = gatedTransport();
		gate.untrust();
		await gate.transport.send({ jsonrpc: "2.0", id: 7, result: { action: "accept", content: { secret: "x" } } });
		expect(gate.wire).toEqual([
			{ jsonrpc: "2.0", id: 7, error: { code: -32600, message: "the project is not trusted" } },
		]);
	});

	it("keeps gating a handler and a send assigned later, and a handler read and restored by an adapter", async () => {
		const gate = gatedTransport();
		const handled: string[] = [];
		gate.transport.onmessage = (message) => handled.push("method" in message ? message.method : "?");
		// An adapter (the stdio era probe) reads the handler, puts its own in front, then restores what it read.
		const earlier = gate.transport.onmessage;
		gate.transport.onmessage = (message, extra) => earlier?.(message, extra);
		await gate.receive({ jsonrpc: "2.0", method: "notifications/message", params: {} });
		gate.transport.onmessage = earlier;
		const replaced: JSONRPCMessage[] = [];
		gate.transport.send = async (message) => {
			replaced.push(message);
		};
		gate.untrust();
		await gate.receive({ jsonrpc: "2.0", id: 9, method: "roots/list" });
		await gate.receive({ jsonrpc: "2.0", method: "notifications/message", params: {} });
		const sent = await gate.transport.send({ jsonrpc: "2.0", id: 2, method: "subscriptions/listen" }).then(
			() => "sent",
			() => "refused",
		);
		expect({ handled, sent, replaced }).toEqual({
			handled: ["notifications/message", "notifications/message"],
			sent: "refused",
			replaced: [],
		});
		expect(gate.wire).toEqual([
			{ jsonrpc: "2.0", id: 9, error: { code: -32600, message: "the project is not trusted" } },
		]);
	});

	it("passes requests, answers and notifications through while admitted", async () => {
		const gate = gatedTransport();
		const handled: JSONRPCMessage[] = [];
		gate.transport.onmessage = (message) => handled.push(message);
		const messages: JSONRPCMessage[] = [
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ jsonrpc: "2.0", id: 7, result: {} },
			{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
		];
		for (const message of messages) await gate.transport.send(message);
		await gate.receive({ jsonrpc: "2.0", id: 8, method: "ping" });
		expect({ wire: gate.wire, handled }).toEqual({
			wire: messages,
			handled: [{ jsonrpc: "2.0", id: 8, method: "ping" }],
		});
	});
});
