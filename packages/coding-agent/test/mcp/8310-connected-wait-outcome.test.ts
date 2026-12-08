import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import {
	attach,
	awaitMcpConnected,
	cleanupRoots,
	makeRoot,
	setConfig,
	stdioServer,
} from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
const services: McpService[] = [];

describe("awaitMcpConnected waits for the connect outcome, not for a clock (senpi#8310)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		await Promise.all(services.splice(0).map((service) => service.dispose("quit")));
		await cleanupRoots(cleanupTasks);
	});

	it("resolves for a connect that is still in flight after ten seconds of clock", async () => {
		// Given: a server whose start is held at a gate, so its connect stays in flight however the clock moves. The
		// connect's own deadline is not under test here, so it is set past the clock advance below.
		const root = makeRoot("8310-held-start", cleanupTasks);
		const gate = `${root.agentDir}/start-gate`;
		setConfig(root, {
			fixture: { ...stdioServer(["--tools", "1", "--start-gate", gate]), connectTimeoutMs: 60_000 },
		});
		const service = new McpService();
		services.push(service);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const attached = attach(service, root, "startup");
		const outcome = awaitMcpConnected(service, "fixture").then(
			() => "connected",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		// When: ten seconds of clock pass while the start is held (CPU starvation on a loaded runner), then the server starts.
		await vi.advanceTimersByTimeAsync(10_050);
		vi.useRealTimers();
		await attached;
		writeFileSync(gate, "");

		// Then: the wait reports the connect that landed, not a timeout of its own.
		expect(await outcome).toBe("connected");
		expect(service.getConnection("fixture")?.state).toBe("connected");
	});
});
