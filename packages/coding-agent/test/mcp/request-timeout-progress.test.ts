import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpToolCatalogEntry } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { callMcpTool } from "../../src/core/extensions/builtin/mcp/expose/call.ts";
import { installModernRequestAdapter } from "../../src/core/extensions/builtin/mcp/modern/request.ts";
import { ModernSdkBridge } from "../../src/core/extensions/builtin/mcp/modern/sdk-bridge.ts";
import { ModernHttpTransport } from "../../src/core/extensions/builtin/mcp/modern/transport.ts";

// D-29 (MCP conformance): the default request timeout, its reset on progress and its hard cap are a config
// default and a protocol contract (spec 2026-07-28 basic/patterns/cancellation Timeouts). Both eras run
// through callMcpTool on a virtual clock; the peer emits progress only when the test's timers say so.

type Script = { progressEveryMs: number | undefined; answerAfterMs: number | undefined };
type Peer = {
	client: Client;
	cancelledAtMs: number[];
	calls: () => number;
	requested: Promise<void>;
	close: () => Promise<void>;
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	vi.useRealTimers();
});

function schedule(script: Script, onProgress: (step: number) => void, onAnswer: () => void): () => void {
	let step = 0;
	const progress =
		script.progressEveryMs === undefined ? undefined : setInterval(() => onProgress(++step), script.progressEveryMs);
	const answer =
		script.answerAfterMs === undefined
			? undefined
			: setTimeout(() => {
					if (progress !== undefined) clearInterval(progress);
					onAnswer();
				}, script.answerAfterMs);
	return () => {
		if (progress !== undefined) clearInterval(progress);
		if (answer !== undefined) clearTimeout(answer);
	};
}

async function legacyPeer(script: Script): Promise<Peer> {
	let calls = 0;
	const cancelledAtMs: number[] = [];
	const requested = Promise.withResolvers<void>();
	const startedAtMs = Date.now();
	const server = new Server({ name: "timeout-fixture", version: "1" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [{ name: "slow", inputSchema: { type: "object" } }],
	}));
	server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		const token = request.params._meta?.progressToken;
		calls++;
		requested.resolve();
		return new Promise((resolve) => {
			const stop = schedule(
				script,
				(step) => {
					if (token !== undefined)
						void extra.sendNotification({
							method: "notifications/progress",
							params: { progressToken: token, progress: step },
						});
				},
				() => resolve({ content: [{ type: "text", text: "done" }] }),
			);
			extra.signal.addEventListener(
				"abort",
				() => {
					cancelledAtMs.push(Date.now() - startedAtMs);
					stop();
				},
				{ once: true },
			);
		});
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "timeout-client", version: "1" });
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return {
		client,
		cancelledAtMs,
		calls: () => calls,
		requested: requested.promise,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

async function modernPeer(script: Script): Promise<Peer> {
	let calls = 0;
	const cancelledAtMs: number[] = [];
	const requested = Promise.withResolvers<void>();
	const startedAtMs = Date.now();
	const encoder = new TextEncoder();
	const client = new Client({ name: "timeout-client", version: "1" });
	installModernRequestAdapter(client, { version: "2026-07-28" });
	const transport = new ModernSdkBridge(
		new ModernHttpTransport({
			url: "https://synthetic.invalid/mcp",
			clientInfo: { name: "timeout-client", version: "1" },
			clientCapabilities: {},
			fetch: async (_url, init) => {
				const request = JSON.parse(String(init?.body)) as {
					id: number;
					method: string;
					params: { _meta?: { progressToken?: string | number } };
				};
				const token = request.params._meta?.progressToken;
				if (request.method === "tools/call") {
					calls++;
					requested.resolve();
				}
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						const send = (message: unknown) =>
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
						const stop = schedule(
							script,
							(step) => {
								if (token !== undefined)
									send({
										jsonrpc: "2.0",
										method: "notifications/progress",
										params: { progressToken: token, progress: step },
									});
							},
							() => {
								send({
									jsonrpc: "2.0",
									id: request.id,
									result: { resultType: "complete", content: [{ type: "text", text: "done" }] },
								});
								controller.close();
							},
						);
						init?.signal?.addEventListener(
							"abort",
							() => {
								cancelledAtMs.push(Date.now() - startedAtMs);
								stop();
							},
							{ once: true },
						);
					},
				});
				return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
			},
		}),
		{
			resultType: "complete",
			supportedVersions: ["2026-07-28"],
			capabilities: { tools: {} },
			_meta: { "io.modelcontextprotocol/serverInfo": { name: "timeout-fixture", version: "1" } },
		},
		"2026-07-28",
	);
	await client.connect(transport);
	return { client, cancelledAtMs, calls: () => calls, requested: requested.promise, close: () => client.close() };
}

async function connectedEntry(era: "legacy" | "modern", script: Script) {
	const peer = await (era === "legacy" ? legacyPeer(script) : modernPeer(script));
	closers.push(peer.close);
	const connection = Object.create(ServerConnection.prototype) as ServerConnection;
	// A timed-out call is a retriable failed send; the renewal reuses this in-process peer.
	Object.defineProperties(connection, {
		client: { value: peer.client },
		state: { value: "connected" },
		markDegraded: { value: () => undefined },
		renew: { value: async () => peer.client },
	});
	const entry: McpToolCatalogEntry = {
		server: "timeout-fixture",
		tool: "slow",
		schema: { type: "object" },
		connection,
		// The configured default, exactly as a server without requestTimeoutMs gets it.
		requestTimeoutMs: normalizeServer({ command: "fixture" }).requestTimeoutMs,
		// Health and readiness preflight are outside this timeout contract.
		invocation: {
			identity: () => ({ owner: entry, operation: "fixture", metadata: "fixture" }),
			resolve: async () => ({ kind: "ready", entry, isCurrent: () => true }),
		},
	};
	return { entry, cancelledAtMs: peer.cancelledAtMs, calls: peer.calls, requested: peer.requested };
}

function settle<T>(promise: Promise<T>) {
	const state: { value?: T; error?: unknown; done: boolean } = { done: false };
	promise.then(
		(value) => Object.assign(state, { value, done: true }),
		(error: unknown) => Object.assign(state, { error, done: true }),
	);
	return state;
}

describe.each(["legacy", "modern"] as const)("MCP tool call timeouts, %s era (D-29)", (era) => {
	it("lets a call that reports progress every 20 s finish after 70 s with default settings", async () => {
		vi.useFakeTimers();
		const { entry, cancelledAtMs, requested } = await connectedEntry(era, {
			progressEveryMs: 20_000,
			answerAfterMs: 70_000,
		});
		const call = settle(callMcpTool(entry, {}, undefined, undefined, "slow", undefined));
		await requested;
		await vi.advanceTimersByTimeAsync(70_000);
		expect(cancelledAtMs).toEqual([]);
		expect(call.error).toBeUndefined();
		expect(call.value).toMatchObject({ kind: "called", result: { content: [{ type: "text", text: "done" }] } });
	});

	it("cancels a call that stays silent at the 60 s default", async () => {
		vi.useFakeTimers();
		const { entry, cancelledAtMs, requested } = await connectedEntry(era, {
			progressEveryMs: undefined,
			answerAfterMs: undefined,
		});
		void callMcpTool(entry, {}, undefined, undefined, "slow", undefined).catch(() => undefined);
		await requested;
		await vi.advanceTimersByTimeAsync(59_000);
		expect(cancelledAtMs).toEqual([]);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(cancelledAtMs[0]).toBe(60_000);
	});

	// A tools/call that timed out was written and may be running: it is never sent again.
	it("rejects a timed-out call without sending it a second time", async () => {
		vi.useFakeTimers();
		const { entry, calls, requested } = await connectedEntry(era, {
			progressEveryMs: undefined,
			answerAfterMs: undefined,
		});
		const call = settle(callMcpTool(entry, {}, undefined, undefined, "slow", undefined));
		await requested;
		await vi.advanceTimersByTimeAsync(180_000);
		expect(calls()).toBe(1);
		expect(call.done).toBe(true);
		expect(call.error).toBeDefined();
	});

	it("cancels a call that reports progress forever at the 600 s total cap", async () => {
		vi.useFakeTimers();
		const { entry, cancelledAtMs, requested } = await connectedEntry(era, {
			progressEveryMs: 20_000,
			answerAfterMs: undefined,
		});
		void callMcpTool(entry, {}, undefined, undefined, "slow", undefined).catch(() => undefined);
		await requested;
		await vi.advanceTimersByTimeAsync(599_000);
		expect(cancelledAtMs).toEqual([]);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(cancelledAtMs[0]).toBe(600_000);
	});
});
