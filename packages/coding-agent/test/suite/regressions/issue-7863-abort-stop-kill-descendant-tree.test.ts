import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { createPtyBashTool } from "../../../src/core/extensions/builtin/terminal/tools/bash.ts";
import type {
	TerminalToolContext,
	TerminalToolResult,
} from "../../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createKillBashTool } from "../../../src/core/extensions/builtin/terminal/tools/kill-bash.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";

// senpi#7863: abort, kill_bash and the builtin's shutdown must kill the command's whole descendant tree,
// including children that left the shell's process group (`timeout` calls setpgid, `setsid` starts a session).

const run = promisify(execFile);
const GONE_DEADLINE_MS = 5000;
const POLL_MS = 50;

interface ProcessRow {
	readonly pid: number;
	readonly ppid: number;
	readonly pgid: number;
	readonly stat: string;
}

async function processTable(): Promise<ProcessRow[]> {
	const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="]);
	return stdout
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.filter((fields) => fields.length >= 4)
		.map(([pid, ppid, pgid, stat]) => ({
			pid: Number(pid),
			ppid: Number(ppid),
			pgid: Number(pgid),
			stat: stat ?? "",
		}));
}

async function descendantsOf(rootPid: number): Promise<ProcessRow[]> {
	const table = await processTable();
	const found: ProcessRow[] = [];
	const queue = [rootPid];
	for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
		for (const row of table) {
			if (row.ppid !== parent) continue;
			found.push(row);
			queue.push(row.pid);
		}
	}
	return found;
}

/** Live (non-zombie) pids among `pids`; a container init may leave killed orphans as zombies for a while. */
async function livePids(pids: readonly number[]): Promise<number[]> {
	const table = await processTable();
	return pids.filter((pid) => table.some((row) => row.pid === pid && !row.stat.startsWith("Z")));
}

/** Bounded wait for every pid to die: polls liveness until none is left or the deadline passes. */
async function waitAllGone(pids: readonly number[]): Promise<number[]> {
	const deadline = Date.now() + GONE_DEADLINE_MS;
	let alive = await livePids(pids);
	while (alive.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		alive = await livePids(pids);
	}
	return alive;
}

async function hasBinary(name: string): Promise<boolean> {
	try {
		await run("sh", ["-c", `command -v ${name}`]);
		return true;
	} catch {
		return false;
	}
}

const posix = process.platform !== "win32";
// `setsid` is absent on stock macOS; that leg is skipped there and only the `timeout` child is exercised.
const setsidAvailable = posix && (await hasBinary("setsid"));

/** A tree with a `timeout` child (own process group) and, where available, a `setsid` child (own session). */
const TREE_COMMAND = [
	"timeout 90 tail -f /dev/null &",
	"T=$!",
	...(setsidAvailable ? ["setsid tail -f /dev/null &", "S=$!"] : []),
	'until pgrep -P "$T" >/dev/null; do :; done',
	// Ready only once the `setsid` child really leads its own session: right after `&` it can still be in ours.
	...(setsidAvailable ? ['until [ "$(ps -o sid= -p "$S" | tr -d " ")" = "$S" ]; do :; done'] : []),
	"echo TREE_READY",
	"wait",
].join("\n");

/** Descendants of the shell once the tree is up, asserting the scenario really left the shell's process group. */
async function capturedTree(shellPid: number): Promise<number[]> {
	const tree = await descendantsOf(shellPid);
	const outsideGroup = tree.filter((row) => row.pgid !== shellPid && row.pid !== row.pgid);
	const ownGroupLeaders = tree.filter((row) => row.pid === row.pgid);
	// `timeout` leads its own group (its `tail` follows it); `setsid tail` leads its own session.
	expect(ownGroupLeaders.length).toBe(setsidAvailable ? 2 : 1);
	expect(outsideGroup.length).toBeGreaterThanOrEqual(1);
	return tree.map((row) => row.pid);
}

function shellPidOf(manager: TerminalManager): number {
	const pid = manager.list()[0]?.runtime.session.pid;
	if (pid === undefined) throw new Error("no live terminal session pid");
	return pid;
}

function onTreeReady(): {
	onUpdate: (update: { content: Array<{ type: string; text?: string }> }) => void;
	ready: Promise<void>;
} {
	let resolveReady: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		resolveReady = resolve;
	});
	return {
		ready,
		onUpdate: (update) => {
			if (update.content.some((block) => block.text?.includes("TREE_READY"))) resolveReady();
		},
	};
}

function firstText(result: TerminalToolResult): string {
	return result.content.find((block) => block.type === "text")?.text ?? "";
}

describe.skipIf(!posix)("senpi#7863 abort and stop kill the bash command's whole descendant tree", () => {
	let manager: TerminalManager;
	let ctx: TerminalToolContext;
	const leaked: number[] = [];

	beforeEach(() => {
		manager = new TerminalManager();
		ctx = { manager, cwd: process.cwd(), defaultCols: 120, defaultRows: 40, getEnv: () => ({ ...process.env }) };
	});

	afterEach(async () => {
		await manager.teardown();
		for (const pid of leaked.splice(0)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	});

	// timeout <= the foreground window takes the plain abort branch; no timeout takes the detach-gate branch.
	it.each([
		{ branch: "kill-on-timeout", timeout: 30 },
		{ branch: "auto-detach window", timeout: undefined },
	])("a foreground abort ($branch) leaves no descendant alive", async ({ timeout }) => {
		const tool = createPtyBashTool(ctx);
		const controller = new AbortController();
		const { onUpdate, ready } = onTreeReady();
		const execution = tool.execute(
			"fg-abort",
			{ command: TREE_COMMAND, ...(timeout === undefined ? {} : { timeout }) },
			controller.signal,
			onUpdate,
		);
		await ready;
		const tree = await capturedTree(shellPidOf(manager));
		leaked.push(...tree);

		controller.abort();
		const result = await execution;
		expect(firstText(result)).toContain("Command aborted");
		expect(await waitAllGone(tree)).toEqual([]);
	});

	it("kill_bash on a background session leaves no descendant alive", async () => {
		const tool = createPtyBashTool(ctx);
		const started = await tool.execute("bg-start", { command: TREE_COMMAND, run_in_background: true });
		const id = (started.details as { bash_id?: string } | undefined)?.bash_id;
		if (id === undefined) throw new Error(`no bash_id in ${firstText(started)}`);
		const runtime = manager.get(id);
		if (!runtime) throw new Error(`no runtime for ${id}`);
		await new Promise<void>((resolve) => {
			const unsubscribe = runtime.onOutput(() => {
				if (!runtime.fullOutput().includes("TREE_READY")) return;
				unsubscribe();
				resolve();
			});
			if (runtime.fullOutput().includes("TREE_READY")) resolve();
		});
		const tree = await capturedTree(shellPidOf(manager));
		leaked.push(...tree);

		const killed = await createKillBashTool(ctx).execute("kill", { bash_id: id });
		expect(firstText(killed)).toBe(`Killed ${id}.`);
		expect(await waitAllGone(tree)).toEqual([]);
	});

	it("the builtin's session_shutdown during a running foreground command leaves no descendant alive", async () => {
		type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
		type Tool = {
			name: string;
			execute: (
				id: string,
				input: { command: string },
				signal: AbortSignal | undefined,
				onUpdate: (update: { content: Array<{ type: string; text?: string }> }) => void,
			) => Promise<TerminalToolResult>;
		};
		const handlers = new Map<string, Handler[]>();
		const tools = new Map<string, Tool>();
		let activeTools: string[] = [];
		const fakePi = {
			registerTool: (tool: Tool) => tools.set(tool.name, tool),
			registerMessageRenderer: () => {},
			on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
			sendMessage: () => {},
			sendUserMessage: () => {},
			getActiveTools: () => activeTools,
			setActiveTools: (next: string[]) => {
				activeTools = next;
			},
			isLoopRemote: () => false,
		} as unknown as ExtensionAPI;
		registerTerminalExtension(fakePi);
		const extensionCtx = {
			cwd: process.cwd(),
			mode: "rpc",
			model: { id: "fixture", api: "anthropic-messages" },
			ui: { notify: () => {}, setStatus: () => {} },
			isProjectTrusted: () => false,
		} as unknown as ExtensionContext;
		for (const handler of handlers.get("session_start") ?? []) await handler({}, extensionCtx);

		const bash = tools.get("bash");
		if (!bash) throw new Error("bash tool not registered");
		const { onUpdate, ready } = onTreeReady();
		const execution = bash.execute("fg-shutdown", { command: TREE_COMMAND }, undefined, onUpdate);
		await ready;
		const tree = await capturedTree(await shellPidFromTree());
		leaked.push(...tree);

		for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, extensionCtx);
		// The kill is awaited inside the shutdown handler: nothing may be left once it returns.
		expect(await livePids(tree)).toEqual([]);
		await execution;
	});
});

/** The shell child of this process that runs the tree (the shutdown case has no manager handle). */
async function shellPidFromTree(): Promise<number> {
	const table = await processTable();
	const candidates = table.filter(
		(row) => row.ppid === process.pid && table.some((child) => child.ppid === row.pid && child.pid === child.pgid),
	);
	const shell = candidates.at(-1);
	if (!shell) throw new Error("no shell child of the test process runs the tree");
	return shell.pid;
}
