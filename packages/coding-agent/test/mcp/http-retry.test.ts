import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { callMcpToolRequest, listMcpTools } from "../../src/core/extensions/builtin/mcp/tool-client.ts";
import {
	connectMcpTransport,
	createMcpTransport,
	shutdownMcpTransport,
} from "../../src/core/extensions/builtin/mcp/transport.ts";
import { spawnHttpFixture } from "./fixtures/spawn-fixture.ts";
import { openFixture } from "./fixtures/subscriptions-http.ts";
import {
	defaultMcpRetryClock,
	type McpRetryClock,
	retryingMcpFetch,
} from "../../src/core/extensions/builtin/mcp/http-retry.ts";

// D-34 (MCP conformance): a transient HTTP failure is retried only where the request provably did not run,
// because tools/call is not idempotent. Delays come from an injected clock; random() is 1 (factor 1.2).

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Outcome = number | { status: number; retryAfter: string } | { code: string };

function script(outcomes: Outcome[]) {
	const sleeps: number[] = [];
	let attempts = 0;
	const clock: McpRetryClock = {
		now: () => Date.parse("2026-11-30T12:00:00Z"),
		random: () => 1,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	};
	const fetch = retryingMcpFetch(async () => {
		const outcome = outcomes[Math.min(attempts++, outcomes.length - 1)];
		if (typeof outcome === "object" && "code" in outcome) {
			throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), outcome) });
		}
		const status = typeof outcome === "number" ? outcome : outcome.status;
		const headers = typeof outcome === "number" ? undefined : { "Retry-After": outcome.retryAfter };
		return new Response(status === 200 ? "{}" : "failure", { status, headers });
	}, clock);
	return { fetch, sleeps, attempts: () => attempts };
}

const post = (method: string, params: Record<string, unknown> = {}, header = false): RequestInit => ({
	method: "POST",
	headers: header ? { "Mcp-Method": method } : {},
	body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
});
const toolCall = post("tools/call", { name: "write" });
const continuation = post("tools/call", { name: "write", inputResponses: { a: { action: "accept" } } });
const listing = post("tools/list");

async function outcome(outcomes: Outcome[], init: RequestInit) {
	const run = script(outcomes);
	const result = await run.fetch("https://mcp.invalid/mcp", init).then(
		(response) => response.status,
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return { result, attempts: run.attempts(), sleeps: run.sleeps };
}

describe("retryingMcpFetch (D-34)", () => {
	it.each([
		["connect refused", { code: "ECONNREFUSED" }, toolCall, 2],
		["connect refused", { code: "ECONNREFUSED" }, listing, 2],
		["DNS failure", { code: "ENOTFOUND" }, toolCall, 2],
		["HTTP 408", 408, toolCall, 2],
		["HTTP 429", 429, toolCall, 2],
		["HTTP 503", 503, toolCall, 2],
		["HTTP 503", 503, listing, 2],
		["HTTP 503", 503, continuation, 1],
		["HTTP 429", 429, continuation, 1],
		["HTTP 500", 500, toolCall, 1],
		["HTTP 502", 502, toolCall, 1],
		["HTTP 504", 504, toolCall, 1],
		["HTTP 502", 502, listing, 2],
		["reset after write", { code: "ECONNRESET" }, toolCall, 1],
		["reset after write", { code: "ECONNRESET" }, listing, 2],
		["HTTP 400", 400, listing, 1],
	] as const)("%s on %#: %i attempt(s) until success", async (_label, failure, init, attempts) => {
		const run = await outcome([failure, 200], init);
		expect(run.attempts).toBe(attempts);
	});

	it("reads the method from the modern Mcp-Method header", async () => {
		const run = await outcome([502, 200], post("tools/list", {}, true));
		expect(run).toMatchObject({ result: 200, attempts: 2 });
	});

	it("stops after two retries, waiting 300 ms then 1200 ms", async () => {
		const run = await outcome([503, 503, 503, 200], listing);
		expect(run).toEqual({ result: 503, attempts: 3, sleeps: [300, 1_200] });
	});

	it("waits as long as a short Retry-After asks", async () => {
		const run = await outcome([{ status: 429, retryAfter: "2" }, 200], toolCall);
		expect(run).toEqual({ result: 200, attempts: 2, sleeps: [2_000] });
	});

	it("honours a Retry-After HTTP date", async () => {
		const run = await outcome([{ status: 503, retryAfter: "Mon, 30 Nov 2026 12:00:05 GMT" }, 200], listing);
		expect(run.sleeps).toEqual([5_000]);
	});

	it("returns the answer without retrying when Retry-After is longer than 10 s", async () => {
		const run = await outcome([{ status: 429, retryAfter: "60" }, 200], listing);
		expect(run).toEqual({ result: 429, attempts: 1, sleeps: [] });
	});

	it("passes GET streams through untouched", async () => {
		const run = await outcome([503, 200], { method: "GET" });
		expect(run).toMatchObject({ result: 503, attempts: 1 });
	});

	it("ends the wait at once when the caller aborts", async () => {
		vi.useFakeTimers();
		const caller = new AbortController();
		const fetch = retryingMcpFetch(async () => new Response("busy", { status: 503 }), defaultMcpRetryClock);
		const pending = fetch("https://mcp.invalid/mcp", { ...listing, signal: caller.signal }).then(
			() => "resolved",
			(error: unknown) => error,
		);
		await vi.advanceTimersByTimeAsync(100);
		caller.abort(new Error("caller gave up"));
		await vi.advanceTimersByTimeAsync(0);
		expect(await pending).toMatchObject({ message: "caller gave up" });
		expect(vi.getTimerCount()).toBe(0);
	});
});

async function legacyServer(failOnce: string) {
	const root = await mkdtemp(join(tmpdir(), "senpi-mcp-retry-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const log = join(root, "requests.log");
	const fixture = await spawnHttpFixture(["--tools", "1", "--fail-once", failOnce, "--request-log", log]);
	cleanups.push(fixture.cleanup);
	const connection = createMcpTransport({
		config: normalizeServer({ type: "http", url: fixture.url, auth: false }),
		logger: createMcpLogger("retry-legacy", { logDir: root }),
		serverName: "retry-legacy",
	});
	await connectMcpTransport(connection);
	cleanups.push(() => shutdownMcpTransport(connection));
	const seen = (method: string) =>
		readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.length > 0 && (JSON.parse(line) as { method: string }).method === method).length;
	return { client: connection.client, seen };
}

async function modernServer(method: string, status: number) {
	const fixture = await openFixture({ failOnce: { method, status } });
	cleanups.push(fixture.close);
	const seen = (name: string) => fixture.requests.filter((request) => request.message.method === name).length;
	return { client: fixture.client, seen };
}

describe.each([
	["legacy", (method: string, status: number) => legacyServer(`${method}:${status}`)],
	["modern", modernServer],
] as const)("transient HTTP failures through the %s transport (D-34)", (_era, server) => {
	it("lists tools after one 503", async () => {
		const peer = await server("tools/list", 503);

		const listed = await listMcpTools(peer.client);

		expect(listed.tools.length).toBeGreaterThan(0);
		expect(peer.seen("tools/list")).toBe(2);
	});

	it("never resends a tools/call answered with 502", async () => {
		const peer = await server("tools/call", 502);
		const tool = (await listMcpTools(peer.client)).tools[0];
		if (tool === undefined) throw new Error("fixture lists no tool");

		await expect(callMcpToolRequest(peer.client, { name: tool.name }, undefined)).rejects.toBeDefined();

		expect(peer.seen("tools/call")).toBe(1);
	});
});
