import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createKeylessAdmission,
	ENGINE_COOLDOWN_BASE_MS,
	KEYLESS_MAX_IN_FLIGHT,
} from "../../src/core/extensions/builtin/websearch/websearch/keyless-admission.ts";
import {
	createSearchRoutingState,
	performSearch,
} from "../../src/core/extensions/builtin/websearch/websearch/search.ts";
import { createWebSearchTool } from "../../src/core/extensions/builtin/websearch/websearch/tool.ts";
import type { WebsearchConfig } from "../../src/core/extensions/builtin/websearch/websearch/types.ts";
import type { ExtensionContext, ExtensionToolContext } from "../../src/core/extensions/types.ts";

function fixture(name: string): string {
	return readFileSync(join(import.meta.dirname, "..", "fixtures", "websearch", name), "utf8");
}

const REQUEST = { query: "shared anonymous capacity", maxResults: 10 };
const html = (body: string, status = 200) =>
	new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

type Route = (url: string) => Response | Promise<Response>;

function stubEngines(routes: Record<string, Route>) {
	const hosts: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			const host = new URL(url).hostname;
			hosts.push(host);
			const route = routes[host];
			if (!route) throw new Error(`unexpected request to ${url}`);
			return route(url);
		}),
	);
	return { hosts };
}

const ddgChallenged: Route = () => html(fixture("duckduckgo-anomaly.html"), 202);
const ddgAnswers: Route = () => html(fixture("duckduckgo-results.html"));

function config(id: string): WebsearchConfig {
	return {
		strategy: "priority",
		fallback: true,
		auto: false,
		providers: [
			{ provider: "duckduckgo-html", id },
			{ provider: "startpage", id },
		],
	};
}

function context(): ExtensionContext {
	return { cwd: "/test-project", model: undefined, modelRegistry: undefined } as unknown as ExtensionContext;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

// senpi#4178: distinct tools (each with its own routing state) share one admission, so a block one of them
// recorded skips the engine for the others instead of letting them burst at it independently.
describe("shared keyless admission", () => {
	it("a cooldown recorded through one tool's state skips the engine for another tool", async () => {
		const shared = createKeylessAdmission();
		const first = { ...config("share-a"), providers: config("share-a").providers };
		stubEngines({ "html.duckduckgo.com": ddgChallenged, "www.startpage.com": () => html("{}") });
		await performSearch(first, REQUEST, undefined, createSearchRoutingState(2, shared)).catch(() => undefined);

		const { hosts } = stubEngines({ "html.duckduckgo.com": ddgAnswers });
		const second = await performSearch(
			config("share-a"),
			REQUEST,
			undefined,
			createSearchRoutingState(2, shared),
		);

		expect(hosts).not.toContain("html.duckduckgo.com");
		expect(second.attempts?.[0]?.skipped).toBe(true);
	});

	it("bounds concurrent in-flight requests to one engine across callers", async () => {
		const shared = createKeylessAdmission();
		const gates: Array<(response: Response) => void> = [];
		let inFlight = 0;
		let peak = 0;
		stubEngines({
			"html.duckduckgo.com": () => {
				inFlight += 1;
				peak = Math.max(peak, inFlight);
				return new Promise<Response>((resolve) => {
					gates.push((response) => {
						inFlight -= 1;
						resolve(response);
					});
				});
			},
		});
		const states = Array.from({ length: KEYLESS_MAX_IN_FLIGHT + 2 }, () =>
			createSearchRoutingState(1, shared),
		);
		const single: WebsearchConfig = {
			strategy: "priority",
			fallback: false,
			auto: false,
			providers: [{ provider: "duckduckgo-html", id: "share-b" }],
		};
		const searches = states.map((state) => performSearch(single, REQUEST, undefined, state));
		await vi.waitFor(() => expect(gates.length).toBe(KEYLESS_MAX_IN_FLIGHT));
		for (const gate of gates.splice(0)) gate(html(fixture("duckduckgo-results.html")));
		const settled = await Promise.allSettled(searches);
		await vi.waitFor(() => expect(gates.length).toBe(KEYLESS_MAX_IN_FLIGHT));
		for (const gate of gates.splice(0)) gate(html(fixture("duckduckgo-results.html")));
		await Promise.allSettled(searches);
		expect(peak).toBe(KEYLESS_MAX_IN_FLIGHT);
		expect(settled).toHaveLength(states.length);
	});

	it("rejects a caller that aborts while waiting for a slot", async () => {
		const shared = createKeylessAdmission();
		const gates: Array<(response: Response) => void> = [];
		stubEngines({
			"html.duckduckgo.com": () =>
				new Promise<Response>((resolve) => {
					gates.push((response) => resolve(response));
				}),
		});
		const single: WebsearchConfig = {
			strategy: "priority",
			fallback: false,
			auto: false,
			providers: [{ provider: "duckduckgo-html", id: "share-c" }],
		};
		const controller = new AbortController();
		const first = performSearch(single, REQUEST, undefined, createSearchRoutingState(1, shared));
		const queued = performSearch(
			single,
			REQUEST,
			controller.signal,
			createSearchRoutingState(1, shared),
		);
		await vi.waitFor(() => expect(gates.length).toBe(1));
		controller.abort();
		await expect(queued).rejects.toThrow();
		gates.splice(0)[0]?.(html(fixture("duckduckgo-anomaly.html"), 202));
		await first.catch(() => undefined);
	});

	it("keeps a cooldown per engine key and clears it on success", () => {
		const admission = createKeylessAdmission();
		const now = Date.now();
		admission.record("engine-a", { kind: "blocked", reason: "rate_limited", retryAfterSeconds: 30 }, now);
		expect(admission.cooldown("engine-a", now)?.reason).toBe("rate_limited");
		expect(admission.cooldown("engine-a", now + ENGINE_COOLDOWN_BASE_MS + 30_000)?.failures).toBe(1);
		expect(admission.cooldown("engine-b", now)).toBeUndefined();
		admission.record("engine-a", { kind: "success" }, now + ENGINE_COOLDOWN_BASE_MS + 31_000);
		expect(admission.cooldown("engine-a", now + ENGINE_COOLDOWN_BASE_MS + 31_000)).toBeUndefined();
	});

	it("a tool whose keyless routes are all blocked tells the user how to configure a keyed provider", async () => {
		const tool = createWebSearchTool(() => ({ ok: true, config: config("share-d"), source: "test" }));
		stubEngines({
			"html.duckduckgo.com": ddgChallenged,
			"www.startpage.com": () => html("<html><body>challenge</body></html>", 403),
		});

		const result = await tool.execute("call-1", { query: REQUEST.query }, undefined, undefined, context() as ExtensionToolContext);

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("blocked or rate-limited");
		expect(text).toContain("/test-project/.senpi/websearch.json");
		expect(text).toContain("SearXNG");
	});
});
