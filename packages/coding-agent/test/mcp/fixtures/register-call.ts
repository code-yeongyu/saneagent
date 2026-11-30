import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";
import type { McpMappedContentBlock } from "../../../src/core/extensions/builtin/mcp/expose/schema-compat.ts";
import { getMcpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import toolSearchExtension from "../../../src/core/extensions/builtin/tool-search/index.ts";
import { getToolSearchService } from "../../../src/core/extensions/builtin/tool-search/service.ts";
import { createToolSearchTool } from "../../../src/core/extensions/builtin/tool-search/tool.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ToolDefinition,
} from "../../../src/core/extensions/types.ts";
import { getMessageText, type Harness } from "../../suite/harness.ts";
import { type FakePi, fakePi, makeRoot, type TestRoot, waitForCondition } from "./service-lifecycle.ts";

export type RegisteredMcpTool = ToolDefinition<TSchema, unknown, unknown>;

export interface CapturingPi extends FakePi {
	toolDefinitions: Map<string, RegisteredMcpTool>;
}

export function mcpRoot(slug: string, cleanupTasks: Array<() => Promise<void>>): TestRoot {
	return makeRoot(`register-call-${slug}`, cleanupTasks);
}

export async function attach(
	root: TestRoot,
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool">,
): Promise<void> {
	const toolSearchService = getToolSearchService({
		getAllTools: () => [],
		getActiveTools: () => pi.getActiveTools(),
		setActiveTools: (names) => pi.setActiveTools([...names]),
	});
	pi.registerTool(createToolSearchTool(toolSearchService));
	await getMcpService().attachSession(
		{ type: "session_start", reason: "startup" },
		{ cwd: root.cwd, isProjectTrusted: () => true },
		pi,
		{ agentDir: root.agentDir },
	);
}

/**
 * Await the startup-race background registration for the given servers.
 * Attach is bounded by MCP_STARTUP_RACE_MS: a connect slower than the race
 * registers its tools in a background continuation, so tests asserting the
 * post-attach tool set must await that refresh the way production consumers
 * (the next turn's tool snapshot) do: through the attach's own settle barrier,
 * so no earlier registration can satisfy the wait (#2177).
 */
export async function awaitMcpToolRegistration(
	serverNames: string | readonly string[],
	timeoutMs = 10_000,
): Promise<void> {
	const names = typeof serverNames === "string" ? [serverNames] : serverNames;
	const settled = await getMcpService().whenAttachSettled(timeoutMs);
	if (settled !== "settled") throw new Error(`MCP attach did not settle within ${timeoutMs}ms`);
	await waitForCondition(
		() =>
			names.every((name) =>
				getMcpService()
					.getTierBSearchable()
					.some((tool) => tool.server === name),
			),
		timeoutMs,
	);
}

/** Subscribe before attach and await the exact prompt catalog registration.
 * Tool registration is not a sufficient barrier: during a startup-raced cold
 * connect, listTools can finish before the cache refresh has listed prompts. */
export function awaitMcpPromptRegistration(serverName: string, promptName: string, timeoutMs = 10_000): Promise<void> {
	const service = getMcpService();
	return new Promise((resolve, reject) => {
		let unsubscribe = (): void => {};
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error(`MCP prompt registration timed out: ${serverName}/${promptName}`));
		}, timeoutMs);
		const check = (): void => {
			const registered = service
				.getMcpPromptServers()
				.some(
					(server) => server.server === serverName && server.prompts.some((prompt) => prompt.name === promptName),
				);
			if (!registered) return;
			clearTimeout(timeout);
			unsubscribe();
			resolve();
		};
		unsubscribe = service.onMcpRegistrationChanged(check);
		check();
	});
}

/** Await registration of one specific tool on a capturing pi (use for proxy
 * gateways / zero-searchable-tool servers where getTierBSearchable stays empty). */
export async function awaitMcpTool(pi: CapturingPi, toolName: string, timeoutMs = 10_000): Promise<void> {
	await waitForCondition(() => pi.toolDefinitions.has(toolName), timeoutMs);
}

/**
 * Harness counterpart of attach(): the harness never emits session_start, so
 * the MCP extension would otherwise attach on the first prompt's
 * before_agent_start. Emit it now and await the raced registration so the
 * first prompt's tool snapshot is deterministic.
 */
export async function attachHarnessSession(harness: Harness, serverNames: string | readonly string[]): Promise<void> {
	await harness.getExtensionRunner().emit({ type: "session_start", reason: "startup" });
	await awaitMcpToolRegistration(serverNames);
}

export function mcpExtensionFor(agentDir: string, activeTools?: string[]): ExtensionFactory {
	return (pi) => {
		toolSearchExtension(pi);
		let attached = false;
		const attachOnce = async (ctx: ExtensionContext): Promise<void> => {
			if (attached) return;
			attached = true;
			await getMcpService().attachSession(
				{ type: "session_start", reason: "startup" },
				{ cwd: ctx.cwd, isProjectTrusted: ctx.isProjectTrusted },
				pi,
				{ agentDir },
			);
			if (activeTools) pi.setActiveTools(activeTools);
		};
		pi.on("before_agent_start", async (_event, ctx) => {
			await attachOnce(ctx);
		});
		pi.on("session_start", async (event, ctx) => {
			if (attached) return;
			attached = true;
			await getMcpService().attachSession(event, ctx, pi, { agentDir });
			if (activeTools) pi.setActiveTools(activeTools);
		});
		pi.on("session_shutdown", (event) => getMcpService().handleSessionShutdown(event));
	};
}

export function capturingPi(activeTools: string[] = []): CapturingPi {
	const base = fakePi(activeTools) as CapturingPi;
	base.toolDefinitions = new Map();
	base.registerTool = function registerTool<TParams extends TSchema, TDetails, TState>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void {
		base.toolDefinitions.set(tool.name, tool as RegisteredMcpTool);
		base.registeredTools.push(tool.name);
		base.activeTools.push(tool.name);
	};
	return base;
}

export function registeredTool(pi: CapturingPi, name: string): RegisteredMcpTool {
	const tool = pi.toolDefinitions.get(name);
	if (!tool) throw new Error(`missing registered tool ${name}`);
	return tool;
}

export async function toolResultTexts(harness: Harness, toolName: string): Promise<string[]> {
	return (await harness.sessionManager.getEntries())
		.filter((entry) => entry.type === "message")
		.map((entry) => entry.message)
		.filter((message): message is typeof message & { role: "toolResult"; toolName: string } => {
			const candidate = message as { role?: string; toolName?: string };
			return candidate.role === "toolResult" && candidate.toolName === toolName;
		})
		.map((message) => getMessageText(message));
}

export function textContent(result: AgentToolResult<unknown>): string {
	const text = result.content.find(
		(block): block is Extract<McpMappedContentBlock, { type: "text" }> => block.type === "text",
	);
	return text?.text ?? "";
}

export function readSchemaFixture(name: string): unknown {
	return JSON.parse(readFileSync(join(import.meta.dirname, "schema", name), "utf8"));
}

export function testContext(): ExtensionContext {
	return { cwd: process.cwd() } as ExtensionContext;
}

export async function expectFileToContain(path: string, needle: string): Promise<void> {
	const deadline = Date.now() + 1500;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const text = await readFile(path, "utf8");
			if (text.includes(needle)) return;
		} catch (error) {
			lastError = error;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw lastError instanceof Error ? lastError : new Error(`file did not contain ${needle}: ${path}`);
}

/** Strip the todo-39 resource utility tools so exact-list assertions written
 * before they existed keep pinning only the server-derived catalog. */
export function withoutMcpUtilityTools(names: readonly string[]): string[] {
	return names.filter((name) => name !== "mcp_list_resources" && name !== "mcp_read_resource");
}
