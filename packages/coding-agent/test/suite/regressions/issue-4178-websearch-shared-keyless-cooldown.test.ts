import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWebSearchTool } from "../../../src/core/extensions/builtin/websearch/websearch/tool.ts";
import type {
	SearchDetails,
	SearchRenderDetails,
	WebsearchConfig,
} from "../../../src/core/extensions/builtin/websearch/websearch/types.ts";
import type { ExtensionContext, ExtensionToolContext } from "../../../src/core/extensions/types.ts";

// senpi#4178: every web_search tool instance (one per session or child) must share one cooldown and one
// in-flight bound per keyless engine, so parallel agents stop hammering the anonymous Exa MCP endpoint.

const T0 = Date.parse("2026-12-08T00:00:00Z");
const EXA_HOST = "mcp.exa.ai";

const rateLimited = () =>
	new Response("Too Many Requests", { status: 429, headers: { "Content-Type": "text/plain", "Retry-After": "30" } });

function stubExa(options: { hold?: boolean } = {}) {
	const requests: string[] = [];
	const parked: Array<() => void> = [];
	const listeners: Array<() => void> = [];
	let released = false;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (new URL(url).hostname !== EXA_HOST) throw new Error(`unexpected request to ${url}`);
			requests.push(url);
			for (const listener of listeners.splice(0)) listener();
			if (options.hold && !released) await new Promise<void>((resolve) => parked.push(resolve));
			return rateLimited();
		}),
	);
	return {
		requests,
		reached(count: number): Promise<void> {
			return new Promise((resolve) => {
				const check = () => (requests.length >= count ? resolve() : listeners.push(check));
				check();
			});
		},
		releaseAll() {
			released = true;
			for (const resume of parked.splice(0)) resume();
		},
	};
}

function exaOnly(id: string): WebsearchConfig {
	return { strategy: "priority", fallback: true, auto: false, providers: [{ provider: "exa-mcp", id }] };
}

function newTool(id: string) {
	return createWebSearchTool(() => ({ ok: true, config: exaOnly(id), source: "test" }));
}

const context = () =>
	({ cwd: "/test-project", model: undefined, modelRegistry: undefined }) as unknown as ExtensionContext;

function search(tool: ReturnType<typeof newTool>, call: string) {
	return tool.execute(
		call,
		{ query: "shared anonymous capacity" },
		undefined,
		undefined,
		context() as ExtensionToolContext,
	);
}

const detailsOf = (result: Awaited<ReturnType<typeof search>>) => result.details as SearchRenderDetails & SearchDetails;
const textOf = (result: Awaited<ReturnType<typeof search>>) =>
	result.content[0]?.type === "text" ? result.content[0].text : "";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: T0 });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("issue #4178: keyless engine cooldown is shared by every web_search instance", () => {
	it("a second tool sends no request while the first tool's 429 cooldown is active, and resumes after it expires", async () => {
		const exa = stubExa();
		const first = await search(newTool("sequential"), "call-a");
		expect(exa.requests).toHaveLength(1);
		expect(detailsOf(first).attempts?.[0]?.blocked).toBe("rate_limited");

		const other = newTool("sequential");
		const second = await search(other, "call-b");

		expect(exa.requests).toHaveLength(1);
		expect(detailsOf(second).attempts?.[0]?.skipped).toBe(true);
		const text = textOf(second);
		expect(text).toContain("exa-mcp/sequential");
		expect(text).toContain("/test-project/.senpi/websearch.json");
		expect(text).toContain("SearXNG");

		vi.setSystemTime(T0 + 60_000);
		await search(other, "call-c");
		expect(exa.requests).toHaveLength(2);
	});

	it("a request queued behind the in-flight bound is skipped once the in-flight requests come back rate-limited", async () => {
		const exa = stubExa({ hold: true });
		const calls = ["a", "b", "c"].map((name) => search(newTool("concurrent"), `call-${name}`));
		await exa.reached(2);
		exa.releaseAll();
		const results = await Promise.all(calls);

		expect(exa.requests).toHaveLength(2);
		expect(results.filter((result) => detailsOf(result).attempts?.[0]?.skipped)).toHaveLength(1);
	});
});
