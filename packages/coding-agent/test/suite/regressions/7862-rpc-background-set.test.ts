import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import senpiCodemode from "../../../../senpi-codemode/src/index.ts";
import { registerTerminalExtension } from "../../../src/core/extensions/builtin/terminal/extension.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#7862: an RPC client sees the session's live background set (detached eval cells and background bash
// sessions) and stops it with `interrupt { background: "stop" }`, also when no turn is running.

const WAIT_MS = 20_000;

// A background command whose process tree the test owns: it starts `tail -f /dev/null`, reports both pids over a
// loopback socket the test listens on, and exits (taking the tail with it) when the test ends that socket.
const TREE_SOURCE = `const net = require("node:net");
const { spawn } = require("node:child_process");
const tail = spawn("tail", ["-f", "/dev/null"], { stdio: "ignore" });
const socket = net.connect(Number(process.argv[2]), "127.0.0.1", () => {
	socket.write(JSON.stringify({ pid: process.pid, tail: tail.pid }) + "\\n");
});
socket.on("data", () => {});
socket.on("end", () => {
	tail.kill();
	process.exit(0);
});
`;

// A cell that runs until the test ends its loopback socket (or the cell is stopped).
const cellSource = (port: number) =>
	[
		'import net from "node:net";',
		`const socket = net.connect(${port}, "127.0.0.1");`,
		'await new Promise((resolve) => { socket.on("data", () => {}); socket.on("close", resolve); });',
		'return "ended";',
	].join(" ");

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Rpc = ReturnType<Fixture["bind"]>;
type RpcRecord = ReturnType<Rpc["messages"]>[number];

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not happen within ${WAIT_MS}ms`)), WAIT_MS);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function setEnv(name: string, value: string): void {
	const saved = process.env[name];
	process.env[name] = value;
	cleanups.push(() => {
		if (saved === undefined) delete process.env[name];
		else process.env[name] = saved;
	});
}

async function listen(): Promise<{ port: number; nextConnection: () => Promise<Socket> }> {
	const server = createServer();
	const queued: Socket[] = [];
	const waiting: Array<(socket: Socket) => void> = [];
	const open = new Set<Socket>();
	server.on("connection", (socket) => {
		open.add(socket);
		socket.on("close", () => open.delete(socket));
		const next = waiting.shift();
		if (next) next(socket);
		else queued.push(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(
		() =>
			new Promise<void>((resolve) => {
				for (const socket of open) socket.destroy();
				server.close(() => resolve());
			}),
	);
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("loopback server has no port");
	return {
		port: address.port,
		nextConnection: () => {
			const socket = queued.shift();
			if (socket) return Promise.resolve(socket);
			return new Promise((resolve) => waiting.push(resolve));
		},
	};
}

function firstLine(socket: Socket): Promise<{ pid: number; tail: number }> {
	return new Promise((resolve) => {
		let buffer = "";
		const onData = (chunk: Buffer) => {
			buffer += String(chunk);
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			socket.off("data", onData);
			resolve(JSON.parse(buffer.slice(0, newline)));
		};
		socket.on("data", onData);
	});
}

function closed(socket: Socket): Promise<void> {
	if (socket.destroyed) return Promise.resolve();
	return new Promise((resolve) => socket.once("close", () => resolve()));
}

/** Running and not a zombie: a reparented zombie waits only for init to reap it. */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
			.trim()
			.startsWith("Z");
	} catch {
		return false;
	}
}

/**
 * A grandchild's exit has no event this process can subscribe to (it is not our child), so its end is read from
 * process state: the one OS boundary here, bounded by the deadline.
 */
async function gone(pid: number): Promise<boolean> {
	const deadline = Date.now() + WAIT_MS;
	while (running(pid)) {
		if (Date.now() > deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return true;
}

async function setup() {
	setEnv("SENPI_PTY_FORCE_PIPE", "1");
	// The cell detaches after one second of its own work instead of the interactive default.
	setEnv("SENPI_CODEMODE_FOREGROUND_SECONDS", "1");
	const dir = mkdtempSync(join(tmpdir(), "senpi-7862-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const tree = join(dir, "tree.cjs");
	writeFileSync(tree, TREE_SOURCE);
	const fixture = await createIdentityHarness({
		extensionFactories: [registerTerminalExtension, (pi) => senpiCodemode(pi)],
	});
	const pids: number[] = [];
	cleanups.push(async () => {
		await fixture.session.executeTool("kill_bash", { all: true });
		for (const pid of pids) if (running(pid)) process.kill(pid, "SIGKILL");
		await fixture.cleanup();
	});
	await fixture.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	return { fixture, tree, pids };
}

function backgroundSets(rpc: Rpc, after = 0): RpcRecord[] {
	return rpc
		.messages()
		.slice(after)
		.filter((record) => record.type === "background_set");
}

function nextSet(rpc: Rpc, predicate: (items: unknown[]) => boolean): Promise<RpcRecord> {
	const after = rpc.messages().length;
	return rpc.waitFor(
		(record) =>
			rpc.messages().indexOf(record) >= after &&
			record.type === "background_set" &&
			Array.isArray(record.items) &&
			predicate(record.items),
		WAIT_MS,
	);
}

function evalCall(code: string, id: string) {
	return fauxAssistantMessage(
		fauxToolCall(
			"eval",
			{ language: "js", code, summary: "background cell", on_timeout: "detach", timeout: 300 },
			{ id },
		),
		{ stopReason: "toolUse" },
	);
}

/** With codemode loaded the model reaches bash through eval; the session's own tool call starts it the same way. */
async function startTree(fixture: Fixture, tree: string, port: number): Promise<void> {
	await fixture.session.executeTool("bash", {
		command: `"${process.execPath}" "${tree}" ${port}`,
		description: "tree",
		run_in_background: true,
	});
}

describe.skipIf(process.platform === "win32")("RPC background set (senpi#7862)", () => {
	it("advertises background_set and lists a background bash session until it ends", async () => {
		const { fixture, tree, pids } = await setup();
		const rpc = fixture.bind({ capabilities: ["background_set"] });
		const info = await rpc.send({ type: "get_protocol_info" });
		expect((info.data as { capabilities: string[] }).capabilities).toContain("background_set");
		expect(backgroundSets(rpc).at(-1)).toMatchObject({ type: "background_set", items: [] });

		const { port, nextConnection } = await listen();
		const connection = nextConnection();
		const appeared = nextSet(rpc, (items) => items.length === 1);
		await startTree(fixture, tree, port);
		const socket = await withTimeout(connection, "the background tree connecting");
		const tree1 = await withTimeout(firstLine(socket), "the tree reporting its pids");
		pids.push(tree1.pid, tree1.tail);

		const item = { kind: "bash_session", id: "bash_1", description: "tree", startedAtMs: expect.any(Number) };
		expect(await appeared).toMatchObject({ type: "background_set", items: [item] });
		expect(await rpc.send({ type: "list_background" })).toMatchObject({
			success: true,
			data: { items: [item] },
		});

		const emptied = nextSet(rpc, (items) => items.length === 0);
		fixture.harness.setResponses([fauxAssistantMessage("noted")]);
		socket.end();
		await withTimeout(emptied, "the set emptying after the session ended");
		expect(await rpc.send({ type: "list_background" })).toMatchObject({ success: true, data: { items: [] } });
	});

	it("lists a detached eval cell until it ends", async () => {
		const { fixture } = await setup();
		const rpc = fixture.bind({ capabilities: ["background_set"] });
		const { port, nextConnection } = await listen();
		const connection = nextConnection();
		const appeared = nextSet(rpc, (items) => items.length === 1);
		fixture.harness.setResponses([evalCall(cellSource(port), "cell-1"), fauxAssistantMessage("detached")]);
		await fixture.session.prompt("run it");
		const socket = await withTimeout(connection, "the cell connecting");

		const item = { kind: "eval_cell", id: "cell-1", description: "background cell", startedAtMs: expect.any(Number) };
		expect(await withTimeout(appeared, "the cell entering the set")).toMatchObject({ items: [item] });
		expect(await rpc.send({ type: "list_background" })).toMatchObject({ success: true, data: { items: [item] } });

		const emptied = nextSet(rpc, (items) => items.length === 0);
		fixture.harness.setResponses([fauxAssistantMessage("noted")]);
		socket.end();
		await withTimeout(emptied, "the set emptying after the cell ended");
		expect(await rpc.send({ type: "list_background" })).toMatchObject({ success: true, data: { items: [] } });
	});

	it("stops every background bash session and detached cell with no turn running, trees included", async () => {
		const { fixture, tree, pids } = await setup();
		const rpc = fixture.bind({ capabilities: ["background_set"] });
		const bash = await listen();
		const cell = await listen();

		// One bash session started outside any turn, one cell a turn left behind.
		const bashConnection = bash.nextConnection();
		await startTree(fixture, tree, bash.port);
		const bashSocket = await withTimeout(bashConnection, "the background tree connecting");
		const treePids = await withTimeout(firstLine(bashSocket), "the tree reporting its pids");
		pids.push(treePids.pid, treePids.tail);
		const cellConnection = cell.nextConnection();
		const both = nextSet(rpc, (items) => items.length === 2);
		fixture.harness.setResponses([evalCall(cellSource(cell.port), "cell-1"), fauxAssistantMessage("detached")]);
		await fixture.session.prompt("run it");
		await withTimeout(cellConnection, "the cell connecting");
		await withTimeout(both, "both entering the set");
		expect(fixture.session.isStreaming).toBe(false);
		let starts = 0;
		cleanups.push(
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start") starts += 1;
			}),
		);

		const emptied = nextSet(rpc, (items) => items.length === 0);
		const answer = await rpc.send({ type: "interrupt", background: "stop" });

		expect(answer).toMatchObject({ success: true, data: { interrupted: false } });
		const background = (answer.data as { background: { stopped: unknown[]; failed: unknown[] } }).background;
		expect(background.failed).toEqual([]);
		expect(background.stopped).toEqual(
			expect.arrayContaining([
				{ kind: "bash", id: "bash_1", description: "tree" },
				{ kind: "eval_cell", id: "cell-1", description: "background cell" },
			]),
		);
		expect(background.stopped).toHaveLength(2);
		await withTimeout(closed(bashSocket), "the background tree dying");
		expect(await gone(treePids.pid)).toBe(true);
		expect(await gone(treePids.tail)).toBe(true);
		expect(await rpc.send({ type: "eval_cells.peek", cellId: "cell-1" })).toMatchObject({
			success: true,
			data: { state: "cancelled" },
		});
		await withTimeout(emptied, "the set emptying");
		await withTimeout(fixture.session.waitForSettledSessionWork(), "the session settling");
		expect(starts).toBe(0);
	});

	it("sends no background_set record to a client that did not ask for it", async () => {
		const { fixture, tree, pids } = await setup();
		const rpc = fixture.bind();
		const watcher = fixture.bind({ capabilities: ["background_set"] });
		const { port, nextConnection } = await listen();
		const connection = nextConnection();
		const appeared = nextSet(watcher, (items) => items.length === 1);
		await startTree(fixture, tree, port);
		const socket = await withTimeout(connection, "the background tree connecting");
		const treePids = await withTimeout(firstLine(socket), "the tree reporting its pids");
		pids.push(treePids.pid, treePids.tail);
		await withTimeout(appeared, "the watching client seeing the session");
		expect(backgroundSets(rpc)).toEqual([]);
	});
});
