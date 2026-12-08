import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type TSchema, Type } from "typebox";
import type { ServerConnectionState } from "../../../src/core/extensions/builtin/mcp/connection-types.ts";
import type { getMcpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionAPI, ToolDefinition } from "../../../src/core/extensions/types.ts";
import { stdioFixtureCommand } from "./spawn-fixture.ts";

const execFileAsync = promisify(execFile);

export interface TestRoot {
	agentDir: string;
	cwd: string;
}

export interface FakePi extends Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool"> {
	activeTools: string[];
	registeredTools: string[];
	setActiveCalls: string[][];
}

export async function cleanupRoots(cleanupTasks: Array<() => Promise<void>>): Promise<void> {
	for (const cleanup of cleanupTasks.splice(0).reverse()) {
		await cleanup();
	}
}

export function makeRoot(slug: string, cleanupTasks: Array<() => Promise<void>>): TestRoot {
	const root = mkdtempSync(join(tmpdir(), `senpi-mcp-service-${slug}-`));
	const testRoot = { agentDir: join(root, "agent"), cwd: join(root, "project") };
	// Owner-only whatever the runner's umask: a `$file` reference refuses a group-writable ancestor (senpi#7667).
	mkdirSync(testRoot.agentDir, { recursive: true, mode: 0o700 });
	mkdirSync(join(testRoot.cwd, ".senpi"), { recursive: true, mode: 0o700 });
	cleanupTasks.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return testRoot;
}

export function setConfig(root: TestRoot, servers: Record<string, unknown>): void {
	writeJson(join(root.agentDir, "mcp.json"), { mcpServers: servers });
}

export function writeProjectConfig(cwd: string, servers: Record<string, unknown>): void {
	writeJson(join(cwd, ".senpi", "mcp.json"), { mcpServers: servers });
}

export function stdioServer(extraArgs: string[]): Record<string, unknown> {
	const fixture = stdioFixtureCommand();
	return { type: "stdio", command: fixture.command, args: [...fixture.args, ...extraArgs], connectTimeoutMs: 2000 };
}

export async function attach(
	service: ReturnType<typeof getMcpService>,
	root: TestRoot,
	reason: "startup" | "reload" | "new",
	projectTrusted = true,
): Promise<void> {
	await service.attachSession(sessionStart(reason), contextFor(root, projectTrusted), fakePi(), {
		agentDir: root.agentDir,
	});
}

export function fakePi(activeTools: string[] = []): FakePi {
	return new FakeExtensionApi(activeTools);
}

export function tool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
}

export function requiredPid(service: ReturnType<typeof getMcpService>, name: string): number {
	const pid = service.getConnection(name)?.getRootPid();
	if (pid === null || pid === undefined) throw new Error(`missing pid for ${name}`);
	return pid;
}

export async function readCounter(file: string): Promise<number> {
	const raw = await readFile(file, "utf8");
	return Number(raw.trim());
}

/** States a connection does not leave without a new attach or a manual reconnect; `degraded` is not one: the service
 * schedules a reconnect for it. */
const TERMINAL_CONNECTION_STATES: ReadonlySet<ServerConnectionState> = new Set([
	"disabled",
	"suspended",
	"needs_auth",
	"needs_client_registration",
]);

/** Await the raced attach-time connect for a server: attach is bounded by the startup race, so a slow connect completes
 * in a background continuation. Resolves on the connect's outcome, never on a clock (senpi#8310): the state is read in
 * the same tick the transition listener subscribes, so no transition is missed, and a terminal state rejects with the
 * connection's own error. The test timeout bounds the wait. */
export function awaitMcpConnected(service: ReturnType<typeof getMcpService>, name: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const settle = (): void => {
			const connection = service.getConnection(name);
			if (connection === undefined) return;
			if (connection.state === "connected") {
				unsubscribe();
				resolve();
			} else if (TERMINAL_CONNECTION_STATES.has(connection.state)) {
				unsubscribe();
				reject(
					new Error(
						`MCP server ${name} ended ${connection.state}: ${connection.lastError?.message ?? "no error"}`,
					),
				);
			}
		};
		const unsubscribe = service.onServerStateChanged((event) => {
			if (event.serverName === name) settle();
		});
		settle();
	});
}

export async function waitForCondition(assertion: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await assertion()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("condition timed out");
}

export async function assertAlive(pid: number): Promise<void> {
	await execFileAsync("kill", ["-0", String(pid)]);
}

class FakeExtensionApi implements FakePi {
	activeTools: string[];
	registeredTools: string[] = [];
	setActiveCalls: string[][] = [];

	constructor(activeTools: string[]) {
		this.activeTools = [...activeTools];
	}

	getActiveTools(): string[] {
		return [...this.activeTools];
	}

	setActiveTools(toolNames: string[]): void {
		this.activeTools = [...toolNames];
		this.setActiveCalls.push([...toolNames]);
	}

	registerTool<TParams extends TSchema, TDetails, TState>(
		toolDefinition: ToolDefinition<TParams, TDetails, TState>,
	): void {
		this.registeredTools.push(toolDefinition.name);
		this.activeTools.push(toolDefinition.name);
	}
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function sessionStart(reason: "startup" | "reload" | "new") {
	return { type: "session_start" as const, reason };
}

function contextFor(root: TestRoot, projectTrusted = true) {
	return { cwd: root.cwd, isProjectTrusted: () => projectTrusted };
}
