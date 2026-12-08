import { afterEach, expect, it, vi } from "vitest";
import { openFixture, type WireRequest } from "./fixtures/subscriptions-http.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";
import { textContent } from "./fixtures/register-call.ts";
import {
	createMcpResourceTools,
	type McpResourceServer,
	readMcpResourceAsText,
} from "../../src/core/extensions/builtin/mcp/resources.ts";
import { collectServerCatalogForCache } from "../../src/core/extensions/builtin/mcp/catalog-cache.ts";
import { mcpElapsedClock } from "../../src/core/extensions/builtin/mcp/wrap.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

/** Holds the connection's timers of one delay so the test steps them; every other delay runs as usual. */
function holdTimers(delay: number) {
	const { schedule, cancel } = mcpElapsedClock;
	const held = new Map<ReturnType<typeof setTimeout>, () => void>();
	vi.spyOn(mcpElapsedClock, "schedule").mockImplementation((callback, ms) => {
		if (ms !== delay) return schedule(callback, ms);
		const timer = schedule(() => undefined, 2 ** 31 - 1);
		timer.unref?.();
		held.set(timer, callback);
		return timer;
	});
	vi.spyOn(mcpElapsedClock, "cancel").mockImplementation((timer) => {
		held.delete(timer);
		cancel(timer);
	});
	return {
		pending: () => held.size,
		fire() {
			const due = [...held];
			held.clear();
			for (const [timer, callback] of due) {
				cancel(timer);
				callback();
			}
		},
	};
}

type Fixture = Awaited<ReturnType<typeof openFixture>>;
const listenRequests = (fixture: Fixture) =>
	fixture.requests.filter(({ message }) => message.method === "subscriptions/listen");
const filterOf = (message: WireRequest) => message.params?.notifications as Record<string, unknown> | undefined;
const resourceServer = (fixture: Fixture): McpResourceServer => ({
	server: "configured-fixture",
	connection: fixture.connection,
	resources: [{ uri: "test://data", name: "data" }],
	resourceTemplates: [],
});
function writeOn(stream: Fixture["streams"][number], method: string, params: Record<string, unknown> = {}) {
	stream.response.write(
		`data: ${JSON.stringify({
			jsonrpc: "2.0",
			method,
			params: { _meta: { "io.modelcontextprotocol/subscriptionId": stream.message.id }, ...params },
		})}\n\n`,
	);
}

it("4193 a connected modern catalog opens subscriptions/listen with list-change opt-ins", async () => {
	const fixture = await openFixture();
	try {
		await fixture.client.listTools();
		await fixture.client.listPrompts();
		await fixture.client.listResources();
		const methods = fixture.requests.map(({ message }) => message.method);
		expect(methods).toContain("server/discover");
		expect(methods).toContain("tools/list");
		// Connect and all initial lists are complete: no timer or network polling guesses.
		expect(methods).toContain("subscriptions/listen");
		const listen = fixture.requests.find(({ message }) => message.method === "subscriptions/listen");
		expect(listen?.message.params?.notifications).toMatchObject({
			toolsListChanged: true,
			promptsListChanged: true,
			resourcesListChanged: true,
		});
	} finally {
		await fixture.close();
	}
});

it("4193 omits undeclared filters and keeps calls independent of the listen lifetime", async () => {
	const fixture = await openFixture({ capabilities: { tools: {}, resources: {}, prompts: {} } });
	try {
		await fixture.client.listTools();
		await fixture.client.listResources();
		await readMcpResourceAsText(resourceServer(fixture), "test://data");
		await fixture.client.callTool({ name: "echo" });
		expect(fixture.requests.map(({ message }) => message.method)).not.toContain("subscriptions/listen");
		expect(fixture.requests.map(({ message }) => message.method)).not.toContain("resources/subscribe");
	} finally {
		await fixture.close();
	}
});

it.each([
	"notifications/tools/list_changed",
	"notifications/prompts/list_changed",
	"notifications/resources/list_changed",
])("4193 %s invalidates and refetches the existing catalog", async (method) => {
	const tools = [{ name: "before", inputSchema: { type: "object" } }];
	const fixture = await openFixture({ tools });
	try {
		const subscribed = fixture.next("subscriptions/listen");
		await collectServerCatalogForCache(fixture.connection, { requestTimeoutMs: 10000 }, "synthetic");
		await subscribed;
		const stream = fixture.streams.at(-1);
		if (!stream) throw new Error("Missing subscription stream");
		const refreshed = Promise.withResolvers<Awaited<ReturnType<typeof collectServerCatalogForCache>>>();
		const off = fixture.connection.onToolsChanged(() => {
			void collectServerCatalogForCache(fixture.connection, { requestTimeoutMs: 10000 }, "synthetic").then(
				refreshed.resolve,
				refreshed.reject,
			);
		});
		tools[0] = { name: "after", inputSchema: { type: "object" } };
		writeOn(stream, method);
		const catalog = await refreshed.promise;
		off();
		expect(catalog.tools.map(({ name }) => name)).toEqual(["after"]);
		expect(fixture.requests.map(({ message }) => message.method)).not.toContain("resources/subscribe");
		// The open stream must not occupy the application request path.
		expect((await fixture.client.callTool({ name: "after" })).content).toEqual([]);
	} finally {
		await fixture.close();
	}
});

// D-46 replaces the 4193 rule that resources/updated refetches the catalog: it marks the read resource instead.
it("resources/updated marks the read resource changed without a list refresh, and the next read clears it", async () => {
	const fixture = await openFixture();
	const debounce = holdTimers(300);
	try {
		const first = fixture.next("subscriptions/listen");
		await fixture.client.listResources();
		await first;
		const server = resourceServer(fixture);
		await readMcpResourceAsText(server, "test://data");
		const second = fixture.next("subscriptions/listen");
		debounce.fire();
		await second;
		const stream = fixture.streams.at(-1);
		if (!stream) throw new Error("Missing subscription stream");
		const causes: string[] = [];
		const off = fixture.connection.onToolsChanged((event) => {
			causes.push(event.cause);
		});
		const [list] = createMcpResourceTools(() => [server]);
		const listed = async () =>
			textContent(await list.execute("list", {}, undefined, undefined, {} as ExtensionToolContext));
		writeOn(stream, "notifications/resources/updated", { uri: "test://data" });
		await waitForCondition(async () => (await listed()).includes("[updated]"), 5000);
		off();
		expect(causes).toEqual([]);
		await readMcpResourceAsText(server, "test://data");
		expect(await listed()).not.toContain("[updated]");
	} finally {
		await fixture.close();
	}
});

// D-46 case 4: the listen filter follows reads, not resources/list.
it("the first listen names no resources; a read reopens it after 300 ms with exactly that URI", async () => {
	const fixture = await openFixture();
	const debounce = holdTimers(300);
	try {
		const first = fixture.next("subscriptions/listen");
		await fixture.client.listResources();
		expect(filterOf(await first)).not.toHaveProperty("resourceSubscriptions");
		await readMcpResourceAsText(resourceServer(fixture), "test://data");
		await waitForCondition(() => debounce.pending() > 0, 5000);
		expect(listenRequests(fixture)).toHaveLength(1);
		const second = fixture.next("subscriptions/listen");
		debounce.fire();
		expect(filterOf(await second)?.resourceSubscriptions).toEqual(["test://data"]);
	} finally {
		await fixture.close();
	}
});

it("keeps the 100 most recently read URIs in the listen filter", async () => {
	const fixture = await openFixture();
	const debounce = holdTimers(300);
	try {
		const first = fixture.next("subscriptions/listen");
		await fixture.client.listResources();
		await first;
		const server = resourceServer(fixture);
		for (let index = 0; index <= 100; index++) await readMcpResourceAsText(server, `test://r${index}`);
		const reopened = fixture.next("subscriptions/listen");
		debounce.fire();
		const uris = filterOf(await reopened)?.resourceSubscriptions;
		expect(uris).toHaveLength(100);
		expect(uris).not.toContain("test://r0");
		expect(uris).toContain("test://r100");
	} finally {
		await fixture.close();
	}
});

// D-43: a graceful end at the fixture boundary, through the real HTTP bridge.
it.each(["response", "cancelled"] as const)(
	"a graceful listen end by %s reopens after one backoff step and keeps delivering list changes",
	async (how) => {
		const fixture = await openFixture();
		const backoff = holdTimers(1000);
		try {
			const first = fixture.next("subscriptions/listen");
			await fixture.client.listTools();
			await first;
			const stream = fixture.streams[0];
			if (!stream) throw new Error("Missing subscription stream");
			const second = fixture.next("subscriptions/listen");
			fixture.endListen(stream, how);
			await waitForCondition(() => backoff.pending() > 0, 5000);
			backoff.fire();
			await second;
			const reopened = fixture.streams[1];
			if (!reopened) throw new Error("Missing reopened stream");
			const changed = Promise.withResolvers<string>();
			const off = fixture.connection.onToolsChanged((event) => changed.resolve(event.cause));
			writeOn(reopened, "notifications/tools/list_changed");
			expect(await changed.promise).toBe("notification");
			off();
		} finally {
			await fixture.close();
		}
	},
);

it("a graceful listen end while the connection is disposed opens no second listen", async () => {
	const fixture = await openFixture();
	const backoff = holdTimers(1000);
	try {
		const first = fixture.next("subscriptions/listen");
		await fixture.client.listTools();
		await first;
		const stream = fixture.streams[0];
		if (!stream) throw new Error("Missing subscription stream");
		const disposed = fixture.connection.dispose();
		fixture.endListen(stream, "response");
		await disposed;
		expect(backoff.pending()).toBe(0);
		expect(listenRequests(fixture)).toHaveLength(1);
	} finally {
		await fixture.close();
	}
});

it("4193 disposal aborts the outstanding HTTP listen stream", async () => {
	const fixture = await openFixture();
	try {
		const listening = fixture.next("subscriptions/listen");
		await fixture.client.listTools();
		await listening;
		const response = fixture.streams[0]?.response;
		if (!response) throw new Error("Missing HTTP listen stream");
		const closed = new Promise<void>((resolve) => response.once("close", resolve));
		await fixture.connection.dispose();
		await closed;
	} finally {
		await fixture.close();
	}
});

it("4193 connection renewal closes its old stream and reestablishes subscriptions", async () => {
	const fixture = await openFixture();
	try {
		const first = fixture.next("subscriptions/listen");
		await fixture.client.listTools();
		const original = await first;
		await readMcpResourceAsText(resourceServer(fixture), "test://data");
		const oldStream = fixture.streams[0]?.response;
		if (!oldStream) throw new Error("Missing old subscription stream");
		const closed = new Promise<void>((resolve) => oldStream.once("close", resolve));
		await fixture.connection.renew();
		await closed;
		const renewed = fixture.next("subscriptions/listen");
		await fixture.connection.client.listTools();
		const reopened = await renewed;
		expect(reopened.id).not.toBe(original.id);
		// D-46: the interest shown before the reconnect is re-established on the new stream.
		expect(filterOf(reopened)?.resourceSubscriptions).toEqual(["test://data"]);
	} finally {
		await fixture.close();
	}
});
