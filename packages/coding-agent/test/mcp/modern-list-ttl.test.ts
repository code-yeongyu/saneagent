import { afterEach, expect, it, vi } from "vitest";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { BuildSystemPromptOptions, ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const stop of cleanup.splice(0).reverse()) await stop();
});

// D-45 (spec server/utilities/caching.mdx:78-84): a list past its ttlMs is re-fetched on the next access, through the
// list-changed refresh path, and TTL is never a polling interval. The fixture declares no listChanged.
it("refreshes a modern tools list once an access finds it past its ttlMs, and never polls", async () => {
	const script = new MrtrScript([]);
	script.toolsListExtra = { ttlMs: 1000 };
	let toolsLists = 0;
	// The refresh path lists resources once per pass, so this counts refreshes.
	let resourceLists = 0;
	script.onRequest = async (request) => {
		if (request.method === "tools/list") toolsLists += 1;
		if (request.method === "resources/list") resourceLists += 1;
	};
	const server = await startMrtrServer(script);
	cleanup.push(server.close);
	// Startup lists at one frozen instant, so every offset below counts from the list's receivedAt.
	vi.useFakeTimers({ toFake: ["Date"] });
	const listedAt = Date.now();
	const service = new McpService();
	cleanup.push(() => service.dispose("quit"));
	let owner: ExtensionAPI | undefined;
	const harness: Harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerMcpServer("fixture", { type: "http", url: server.url, auth: false, exposure: "direct" });
			},
			(pi) => {
				owner = pi;
				return createMcpExtension(service)(pi);
			},
		],
	});
	cleanup.push(async () => harness.cleanup());
	await harness.session.bindExtensions({ mode: "tui" });
	expect(await service.whenAttachSettled(10_000)).toBe("settled");
	if (owner === undefined) throw new Error("MCP extension owner missing");
	const pi = owner;
	expect(pi.getAllTools().map((tool) => tool.name)).toContain("mcp_fixture_fixture");
	// The connect's own list-changed pass re-lists tools once and leaves the cached catalog as it was.
	await waitForCondition(() => toolsLists === 2, 10_000);
	const startupLists = toolsLists;
	const startupRefreshes = resourceLists;
	expect(startupRefreshes).toBe(1);

	// Later answers add a tool; only a refresh can surface it.
	script.tools = [
		{ name: "fixture", inputSchema: { type: "object" } },
		{ name: "added", inputSchema: { type: "object" } },
	];
	const turnStart = () =>
		harness
			.getExtensionRunner()
			.emitBeforeAgentStart("", undefined, "BASE", { cwd: process.cwd() } as BuildSystemPromptOptions);
	vi.useRealTimers();
	vi.useFakeTimers({ now: listedAt });

	// 1. Access within the ttl: served from the current catalog, nothing is re-listed.
	await vi.advanceTimersByTimeAsync(500);
	await turnStart();
	await vi.advanceTimersByTimeAsync(400);
	expect(toolsLists).toBe(startupLists);

	// 2. Access past the ttl schedules one refresh, and the added tool registers.
	await vi.advanceTimersByTimeAsync(101);
	await turnStart();
	await vi.advanceTimersByTimeAsync(1000);
	// The re-list is real network I/O: let it settle on real timers.
	vi.useRealTimers();
	await waitForCondition(() => pi.getAllTools().some((tool) => tool.name === "mcp_fixture_added"), 10_000);
	expect(toolsLists).toBeGreaterThan(startupLists);
	expect(resourceLists).toBe(startupRefreshes + 1);
	const refreshedLists = toolsLists;

	// 3. No access: no timer re-lists, however long the list stays stale.
	vi.useFakeTimers({ now: listedAt + 2001 });
	await vi.advanceTimersByTimeAsync(10_000);
	expect(toolsLists).toBe(refreshedLists);
	expect(resourceLists).toBe(startupRefreshes + 1);
});
