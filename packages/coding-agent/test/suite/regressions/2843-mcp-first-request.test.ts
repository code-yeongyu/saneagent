import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { createMcpExtension } from "../../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import {
	MCP_ATTACH_SETTLE_TIMEOUT_MS,
	MCP_STARTUP_TIMEOUT_ENV,
} from "../../../src/core/extensions/builtin/mcp/startup-race.ts";
import { cleanupRoots, fakePi, makeRoot, setConfig } from "../../mcp/fixtures/service-lifecycle.ts";
import { sharingHttpFixture } from "../../mcp/fixtures/sharing-http.ts";
import { createHarness } from "../harness.ts";

// senpi#4880: "not blocked by the catalog" is proven by event order, not a test-picked wall clock. A witness
// `whenAttachSettled()` starts before the step under test and reports "timeout" when the production settle budget runs
// out with the catalog still held. A regressed step that waits for the settle, or for a startup window set above it,
// finishes after the witness; a step that does not wait finishes first.
const STARTUP_WINDOW_MS = MCP_ATTACH_SETTLE_TIMEOUT_MS * 2;

function settleWitness(service: McpService, order: string[]): Promise<void> {
	return service.whenAttachSettled().then((result) => {
		order.push(`attach-settle:${result}`);
	});
}

it("delivers the first provider request and response while a cold MCP catalog is held", async () => {
	const cleanup: Array<() => Promise<void>> = [];
	const root = makeRoot("2843-first-request", cleanup);
	const fixture = await sharingHttpFixture();
	const service = new McpService();
	const originalAgentDir = process.env[ENV_AGENT_DIR];
	const originalStartupTimeout = process.env[MCP_STARTUP_TIMEOUT_ENV];
	const listEntered = fixture.holdLists();
	const firstRequest = Promise.withResolvers<readonly string[]>();
	const order: string[] = [];
	process.env[ENV_AGENT_DIR] = root.agentDir;
	process.env[MCP_STARTUP_TIMEOUT_ENV] = String(STARTUP_WINDOW_MS);
	setConfig(root, {
		fx: { type: "http", url: fixture.url, auth: false, lifecycle: "eager", startupTimeoutMs: STARTUP_WINDOW_MS },
	});
	let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
	let prompt: Promise<unknown> | undefined;
	let witness: Promise<void> | undefined;
	try {
		harness = await createHarness({ extensionFactories: [createMcpExtension(service)] });
		harness.setResponses([
			(context) => {
				order.push("first-request");
				firstRequest.resolve(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("fixture response");
			},
		]);
		await harness.getExtensionRunner().emit({ type: "session_start", reason: "startup" });
		witness = settleWitness(service, order);
		prompt = harness.session.prompt("first request").catch((error: unknown) => error);
		const tools = await firstRequest.promise;
		// Only which event came first decides; the witness may still time out later while the held catalog waits.
		expect(order[0], "the first provider request waited for MCP catalog readiness").toBe("first-request");
		await listEntered;
		expect(tools).not.toContain("mcp_fx_echo");
		expect(await prompt).toBeUndefined();
		expect(harness.session.messages.some((message) => message.role === "assistant")).toBe(true);
	} finally {
		fixture.releaseLists();
		await prompt;
		await witness;
		await service.dispose("quit");
		harness?.cleanup();
		await fixture.close();
		restoreEnv(ENV_AGENT_DIR, originalAgentDir);
		restoreEnv(MCP_STARTUP_TIMEOUT_ENV, originalStartupTimeout);
		await cleanupRoots(cleanup);
	}
});

it("publishes a connecting RPC inventory without waiting for the first remote catalog", async () => {
	const cleanup: Array<() => Promise<void>> = [];
	const root = makeRoot("2843-rpc-inventory", cleanup);
	const fixture = await sharingHttpFixture();
	const service = new McpService();
	const listEntered = fixture.holdLists();
	const order: string[] = [];
	setConfig(root, {
		fx: { type: "http", url: fixture.url, auth: false, lifecycle: "eager", startupTimeoutMs: STARTUP_WINDOW_MS },
	});
	const attach = service
		.attachSession(
			{ type: "session_start", reason: "startup" },
			{ cwd: root.cwd, isProjectTrusted: () => true, mode: "rpc" },
			fakePi(),
			{ agentDir: root.agentDir },
		)
		.then(() => {
			order.push("attached");
		});
	const witness = settleWitness(service, order);
	try {
		await attach;
		expect(order[0], "RPC session admission waited for MCP catalog readiness").toBe("attached");
		await listEntered;
		const server = service.getWireStatusSnapshot().servers.find((server) => server.name === "fx");
		expect(server?.status).toBe("connecting");
		expect(server?.tools).toEqual([]);
	} finally {
		fixture.releaseLists();
		await attach;
		await witness;
		await service.dispose("quit");
		await fixture.close();
		await cleanupRoots(cleanup);
	}
});

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}
