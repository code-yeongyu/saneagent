import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { KernelToHostMessage } from "../src/bridge/protocol.ts";
import type { JavaScriptInterruptBounds } from "../src/kernels/js/interrupt-bounds.ts";

const kernelModulePath = fileURLToPath(new URL("../src/kernels/js/context-manager.ts", import.meta.url));
const bunAvailable = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();

type Result = Extract<KernelToHostMessage, { type: "result" }>;

type DriverReport = {
	readonly result: Result;
	readonly stateRetained: boolean;
	readonly childAliveAtStop: boolean;
	readonly childAlive: boolean;
	readonly grandchildAliveAtStop: boolean;
	readonly grandchildAlive: boolean;
	readonly next: Result;
	readonly note: string | undefined;
};

// #2275: each case picks the stop path it is about through the kernel's bounds instead of
// racing the production 500 ms acknowledgement deadline against host load. Cooperative cases
// get bounds no loaded host reaches; blocked-worker cases get bounds a blocked worker always misses.
const COOPERATIVE_BOUNDS: JavaScriptInterruptBounds = { ackMs: 20_000, graceMs: 20_000, terminateDeadlineMs: 20_000 };
const BLOCKED_WORKER_BOUNDS: JavaScriptInterruptBounds = { ackMs: 50, graceMs: 50, terminateDeadlineMs: 100 };

// The exit poll waits on process state and ends as soon as the tree is gone; its bound is only a circuit breaker.
const CHILD_EXIT_POLL_MS = 25;
const CHILD_EXIT_POLL_ROUNDS = 400;
const BLOCKED_WORKER_HOLD_SECONDS = 8;
const DRIVER_TIMEOUT_MS = 90_000;
// #2881: a loaded host answers the stop's first process-table reads late. The `ps` first on the kernel's PATH holds
// the first two reads after the stop is requested (the tree snapshot and the own-group lookup) for this long.
const SLOW_LOOKUP_SECONDS = 1;
const SLOW_PS_SHIM = [
	"#!/bin/sh",
	'if [ -e "$PS_SLOW_DIR/armed" ] && { mkdir "$PS_SLOW_DIR/1" 2>/dev/null || mkdir "$PS_SLOW_DIR/2" 2>/dev/null; }; then',
	`  sleep ${SLOW_LOOKUP_SECONDS}`,
	"fi",
	'exec "$REAL_PS" "$@"',
	"",
].join("\n");
const TEST_TIMEOUT_MS = 120_000;

const SPAWN_CHILD_CELL =
	'globalThis.childMarker = 1; const child = Bun.spawn(["sleep", "30"]); print("MARK=" + child.pid); await child.exited; return "exited"';
// `print` posts synchronously, so MARK reaching the host means the worker is already inside
// `Bun.spawnSync`: the interrupt can only be read after the blocking call returns.
const SYNC_BLOCK_CELL = `globalThis.childMarker = 1; print("MARK=0"); Bun.spawnSync(["sleep", "${BLOCKED_WORKER_HOLD_SECONDS}"]); return "unblocked"`;
// #1697: the worker that owns this child is abandoned while blocked, so only
// the host can still retire the child it was told about.
const SPAWN_THEN_SYNC_BLOCK_CELL = `globalThis.childMarker = 1; const child = Bun.spawn(["sleep", "30"]); print("MARK=" + child.pid); Bun.spawnSync(["sleep", "${BLOCKED_WORKER_HOLD_SECONDS}"]); return "unblocked"`;
// The interrupted cell keeps awaiting a shell whose sleep grandchild would
// otherwise be reparented to init when only the shell is signalled.
const SPAWN_TREE_CELL = [
	"globalThis.childMarker = 1;",
	'const child = Bun.spawn(["sh", "-c", "sleep 30 & echo $!; wait"], { stdout: "pipe" });',
	"const { value } = await child.stdout.getReader().read();",
	'print("MARK=" + child.pid + " GRAND=" + new TextDecoder().decode(value).trim());',
	'await child.exited; return "exited"',
].join(" ");

// #2788: a loop that keeps spawning short children never settles on its own: each killed child lets the loop
// spawn the next one. A stop must still keep the worker, and the released loop must not spawn again.
const SPAWN_LOOP_CELL = [
	"globalThis.childMarker = 1;",
	'print("MARK=0");',
	'for (;;) { await Bun.spawn(["sleep", "0.2"]).exited; }',
].join(" ");

// #2788: a Bun.sleep polling loop stops ticking on Stop instead of running on in the kept worker.
const SLEEP_LOOP_CELL = [
	"globalThis.childMarker = 1; globalThis.ticks = 0;",
	'print("MARK=0");',
	"for (;;) { await Bun.sleep(10); globalThis.ticks += 1; }",
].join(" ");

function driverSource(cell: string, bounds: JavaScriptInterruptBounds, nextCode: string): string {
	return [
		'import { mkdirSync } from "node:fs";',
		'import { writeFile } from "node:fs/promises";',
		`import { JavaScriptKernel } from ${JSON.stringify(kernelModulePath)};`,
		"const [reportPath] = process.argv.slice(2);",
		`const kernel = new JavaScriptKernel({ sessionId: "interrupt-bun", cwd: process.cwd(), parallelPoolWidth: 1, interruptBounds: ${JSON.stringify(bounds)} });`,
		"const marker = Promise.withResolvers();",
		"let grandchildPid = 0;",
		"const run = kernel.run({",
		'  cellId: "interrupt-target",',
		`  code: ${JSON.stringify(cell)},`,
		"  timeoutMs: 60_000,",
		"  onMessage: (message) => {",
		'    if (message.type !== "text") return;',
		"    const grand = /GRAND=(\\d+)/.exec(message.data);",
		"    if (grand) grandchildPid = Number(grand[1]);",
		"    const match = /MARK=(\\d+)/.exec(message.data);",
		"    if (match) marker.resolve(Number(match[1]));",
		"  },",
		"});",
		"const pid = await marker.promise;",
		'if (process.env.PS_SLOW_DIR) mkdirSync(process.env.PS_SLOW_DIR + "/armed");',
		'const handle = await kernel.interrupt("kill-child");',
		"const result = await run;",
		"const stateRetained = await handle.stateRetained;",
		// A zombie (defunct) child is terminated, awaiting reap by its owner; treat it as not running.
		'const isAlive = (target) => { if (target === 0) return false; try { process.kill(target, 0); } catch { return false; } const stat = Bun.spawnSync([process.env.REAL_PS ?? "ps", "-o", "stat=", "-p", String(target)]).stdout.toString().trim(); return stat.length > 0 && !stat.startsWith("Z"); };',
		"const childAliveAtStop = isAlive(pid);",
		"const grandchildAliveAtStop = isAlive(grandchildPid);",
		`for (let round = 0; round < ${CHILD_EXIT_POLL_ROUNDS} && (isAlive(pid) || isAlive(grandchildPid)); round += 1) await Bun.sleep(${CHILD_EXIT_POLL_MS});`,
		"const childAlive = isAlive(pid);",
		"const grandchildAlive = isAlive(grandchildPid);",
		'for (const target of [pid, grandchildPid]) { if (isAlive(target)) { try { process.kill(target, "SIGKILL"); } catch {} } }',
		`const next = await kernel.run({ cellId: "after-interrupt", code: ${JSON.stringify(nextCode)}, timeoutMs: 60_000 });`,
		"await kernel.close();",
		'await writeFile(reportPath, JSON.stringify({ result, stateRetained, childAliveAtStop, childAlive, grandchildAliveAtStop, grandchildAlive, next, note: handle.note }), "utf8");',
	].join("\n");
}

async function runInterruptDriver(
	cell: string,
	bounds: JavaScriptInterruptBounds,
	nextCode = "return globalThis.childMarker",
	options: { readonly slowLookups?: boolean } = {},
): Promise<DriverReport> {
	const root = await mkdtemp(join(tmpdir(), "senpi-interrupt-bun-"));
	try {
		const driverPath = join(root, "driver.ts");
		const reportPath = join(root, "report.json");
		await writeFile(driverPath, driverSource(cell, bounds, nextCode), "utf8");
		const env = options.slowLookups === true ? await slowLookupEnv(root) : process.env;
		const run = spawnSync("bun", [driverPath, reportPath], {
			encoding: "utf8",
			cwd: root,
			env,
			timeout: DRIVER_TIMEOUT_MS,
		});
		if (run.status !== 0) throw new Error(`bun driver exited with ${run.status}: ${run.stderr}`);
		return JSON.parse(await readFile(reportPath, "utf8"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function slowLookupEnv(root: string): Promise<NodeJS.ProcessEnv> {
	const bin = join(root, "bin");
	const slowDir = join(root, "slow");
	await mkdir(bin);
	await mkdir(slowDir);
	await writeFile(join(bin, "ps"), SLOW_PS_SHIM, "utf8");
	await chmod(join(bin, "ps"), 0o755);
	return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, PS_SLOW_DIR: slowDir, REAL_PS: realPs };
}

describe.skipIf(!bunAvailable)("JavaScript kernel under Bun interrupts a running cell", () => {
	it(
		"Given a cell awaiting `Bun.spawn(...).exited` when interrupted then the child is killed and the worker state survives",
		async () => {
			const report = await runInterruptDriver(SPAWN_CHILD_CELL, COOPERATIVE_BOUNDS);

			expect(report.result).toMatchObject({ ok: false, error: { message: expect.stringContaining("kill-child") } });
			expect(report.note).toBeUndefined();
			expect(report.childAlive).toBe(false);
			expect(report.stateRetained).toBe(true);
			expect(report.next).toMatchObject({ ok: true, valueRepr: "1" });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"Given a worker blocked in `Bun.spawnSync` when interrupted past its deadlines then the worker is abandoned and a fresh worker serves the next cell",
		async () => {
			const report = await runInterruptDriver(SYNC_BLOCK_CELL, BLOCKED_WORKER_BOUNDS);

			expect(report.result).toMatchObject({ ok: false, error: { message: expect.stringContaining("kill-child") } });
			expect(report.stateRetained).toBe(false);
			expect(report.note).toMatch(/synchronous/iu);
			expect(report.note).toContain(`${BLOCKED_WORKER_BOUNDS.terminateDeadlineMs}ms`);
			expect(report.next).toMatchObject({ ok: true });
			expect(report.next).not.toHaveProperty("valueRepr");
		},
		TEST_TIMEOUT_MS,
	);

	// #1697: the abandoned worker's children were dropped with its references.
	it(
		"Given a worker abandoned in `Bun.spawnSync` after spawning a child when interrupted then the host retires that child",
		async () => {
			const report = await runInterruptDriver(SPAWN_THEN_SYNC_BLOCK_CELL, BLOCKED_WORKER_BOUNDS);

			expect(report.note).toMatch(/synchronous/iu);
			expect(report.stateRetained).toBe(false);
			// The blocked worker can never reap or kill it, so the child is gone at stop only if the host retired it.
			expect(report.childAliveAtStop).toBe(false);
			expect(report.childAlive).toBe(false);
			expect(report.next).toMatchObject({ ok: true });
			expect(report.next).not.toHaveProperty("valueRepr");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"Given a cell looping over short Bun.spawn children when interrupted then the worker state survives",
		async () => {
			const report = await runInterruptDriver(SPAWN_LOOP_CELL, COOPERATIVE_BOUNDS);

			expect(report.result).toMatchObject({ ok: false, error: { message: expect.stringContaining("kill-child") } });
			expect(report.stateRetained).toBe(true);
			expect(report.next).toMatchObject({ ok: true, valueRepr: "1" });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"Given a cell polling on Bun.sleep when interrupted then the loop stops and the worker state survives",
		async () => {
			const report = await runInterruptDriver(
				SLEEP_LOOP_CELL,
				COOPERATIVE_BOUNDS,
				"const before = globalThis.ticks; await Bun.sleep(200); return [globalThis.childMarker, globalThis.ticks === before]",
			);
			expect(report.stateRetained).toBe(true);
			expect(report.next).toMatchObject({ ok: true, valueRepr: "[1,true]" });
		},
		TEST_TIMEOUT_MS,
	);

	// #1697: interrupt signalled the tracked shell only, leaving its sleep to init.
	// #2881: the stop's own release killed its slow process-table reads, so neither kill leg found the grandchild.
	it(
		"Given a cell awaiting a shell that forked a grandchild when interrupted while process lookups are slow then the whole tree is gone when the stop resolves",
		async () => {
			const report = await runInterruptDriver(SPAWN_TREE_CELL, COOPERATIVE_BOUNDS, undefined, { slowLookups: true });

			expect(report.result).toMatchObject({ ok: false, error: { message: expect.stringContaining("kill-child") } });
			expect(report.note).toBeUndefined();
			expect(report.childAliveAtStop).toBe(false);
			expect(report.grandchildAliveAtStop).toBe(false);
			expect(report.childAlive).toBe(false);
			expect(report.grandchildAlive).toBe(false);
			expect(report.stateRetained).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);
});
