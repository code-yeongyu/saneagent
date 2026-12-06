import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { Duplex, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { hostSpawnEnv } from "../helpers/rpc-host-spawn-env.ts";

const KEY_FD = 5;
const children: ChildProcess[] = [];
const closes = new Map<ChildProcess, Promise<unknown>>();
// senpi#4839: every key-pipe error is recorded and checked after the child closes, so none escapes the test that caused it.
const keyPipeErrors = new Map<ChildProcess, { errors: NodeJS.ErrnoException[]; unreadKey: boolean }>();

// `unreadKey`: the bootstrap refuses before it reads, so it closes the descriptor with the key still queued and the
// writer's socket ends with ECONNRESET. Only that reset, and only in such a test, is an expected key-pipe error.
function keyPipe(child: ChildProcess, options: { unreadKey?: boolean } = {}): Writable {
	const pipe = child.stdio.at(KEY_FD);
	if (!pipe || !("write" in pipe)) throw new Error("bootstrap child has no key pipe");
	const watched = keyPipeErrors.get(child);
	if (watched) {
		watched.unreadKey ||= options.unreadKey === true;
	} else {
		const errors: NodeJS.ErrnoException[] = [];
		keyPipeErrors.set(child, { errors, unreadKey: options.unreadKey === true });
		pipe.on("error", (error: NodeJS.ErrnoException) => errors.push(error));
	}
	return pipe;
}
afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		}
		// close follows every stdio stream's close, so the key pipe has reported any error by now.
		await closes.get(child);
	}
	closes.clear();
	const unexpected = [...keyPipeErrors.values()].flatMap(({ errors, unreadKey }) =>
		errors.filter((error) => !(unreadKey && error.code === "ECONNRESET")),
	);
	keyPipeErrors.clear();
	expect(unexpected).toEqual([]);
});

function start(runtime: string, args: string[] = [], env: Readonly<Record<string, string>> = {}) {
	const child = spawn(
		runtime,
		[
			...(runtime === "bun" ? [] : ["--import", "tsx"]),
			join(
				import.meta.dirname,
				args[0]?.startsWith("readiness-")
					? "rpc-internal-bootstrap-readiness-harness.ts"
					: "rpc-internal-bootstrap-harness.ts",
			),
			...args,
		],
		{
			env: { ...hostSpawnEnv(), ...env, SENPI_RPC_INTERNAL_KEY_FD: String(KEY_FD) },
			// stdin is a pipe the bootstrap must leave alone; the key arrives on its own descriptor (senpi#4839).
			stdio: ["pipe", "ignore", "pipe", "pipe", "ipc", "pipe"],
		},
	);
	children.push(child);
	closes.set(child, once(child, "close"));
	let stderr = "";
	child.stderr?.on("data", (data) => {
		stderr += String(data);
	});
	return { child, stderr: () => stderr };
}

// senpi#4737: reject failures at exit, but let clean exits drain IPC through close.
function message(child: ChildProcess, stderr: () => string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const received = (value: unknown) => {
			cleanup();
			resolve(value);
		};
		const exited = (code: number | null, signal: NodeJS.Signals | null, drained = false) => {
			if (!drained && code === 0 && signal === null) return;
			cleanup();
			const reason = `bootstrap exited ${code} (signal ${signal ?? "none"}) before reporting`;
			const error = new Error(`${reason}\n${stderr() || "(no stderr)"}`);
			if (!drained) {
				child.once("close", () => {
					error.message = `${reason}\n${stderr() || "(no stderr)"}`;
				});
			}
			reject(error);
		};
		const closed = (code: number | null, signal: NodeJS.Signals | null) => exited(code, signal, true);
		const failed = (cause: Error) => {
			cleanup();
			reject(new Error(`bootstrap failed to spawn before reporting\n${stderr() || "(no stderr)"}`, { cause }));
		};
		const cleanup = () => {
			child.off("message", received);
			child.off("exit", exited);
			child.off("close", closed);
			child.off("error", failed);
		};
		child.once("message", received);
		child.once("exit", exited);
		child.once("close", closed);
		child.once("error", failed);
	});
}

// senpi#3795: real socketpair stdin, on both runtimes; no inherited agent profile.
describe.skipIf(process.platform === "win32")("internal key descriptor bootstrap", () => {
	// senpi#4737: exit may precede the last IPC message; close is the clean-exit boundary.
	it("delivers IPC delayed until after a clean exit", async () => {
		const child = spawn("node", ["-e", 'process.send({ type: "eof" }); process.exit(0);'], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		children.push(child);
		const emit = child.emit.bind(child);
		let pending: unknown[] | undefined;
		let exitDelivered = false;
		let messageAfterExit = false;
		// Delay only delivery, not the real child or its IPC bytes. Preserve message-before-close ordering.
		child.emit = (event: string | symbol, ...args: unknown[]) => {
			if (event === "message" && !exitDelivered) {
				pending = args;
				return true;
			}
			if (event === "message") messageAfterExit = exitDelivered;
			const result = emit(event, ...args);
			if (event === "exit") {
				exitDelivered = true;
				if (pending !== undefined) {
					messageAfterExit = true;
					emit("message", ...pending);
					pending = undefined;
				}
			}
			return result;
		};
		const close = once(child, "close");
		try {
			await expect(message(child, () => "")).resolves.toEqual({ type: "eof" });
			expect(messageAfterExit).toBe(true);
		} finally {
			await close;
			child.emit = emit;
		}
	});

	it("rejects a clean exit without a report only after close", async () => {
		const child = spawn("node", ["-e", "process.exit(0);"], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		children.push(child);
		let closed = false;
		child.once("close", () => {
			closed = true;
		});
		const close = once(child, "close");
		try {
			await message(child, () => "").then(
				() => {
					throw new Error("missing report accepted");
				},
				(error: unknown) => {
					expect(error).toBeInstanceOf(Error);
					expect(closed).toBe(true);
				},
			);
		} finally {
			await close;
		}
	});

	// senpi#4737: a descendant owns stderr until explicitly released, independently of its parent's exit.
	it("rejects on exit while a descendant holds stderr open", async () => {
		const holder = `
			const { Socket } = require("node:net");
			const { writeSync } = require("node:fs");
			const control = new Socket({ fd: 3, readable: true, writable: false });
			control.once("data", () => {
				writeSync(2, "after-exit");
				process.exit(0);
			});
			control.once("end", () => process.exit(0));
			control.resume();
			writeSync(2, "before-exit");
			process.send("ready");
		`;
		const child = spawn(
			"node",
			[
				"-e",
				`
			const { spawn } = require("node:child_process");
			const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], {
				stdio: ["ignore", "ignore", "inherit", 3, "ipc"],
			});
			holder.once("message", () => process.send("ready"));
			process.once("message", () => process.exit(7));
		`,
			],
			{ stdio: ["ignore", "ignore", "pipe", "pipe", "ipc"] },
		);
		children.push(child);
		const control = child.stdio[3] as Duplex;
		let stderr = "";
		child.stderr?.on("data", (data) => {
			stderr += String(data);
		});
		const childStderr = child.stderr;
		if (childStderr === null) throw new Error("bootstrap child has no stderr pipe");
		const firstStderr = once(childStderr, "data");
		let closed = false;
		const close = once(child, "close").then(() => {
			closed = true;
		});
		try {
			await once(child, "message");
			await firstStderr;
			let failure: Error | undefined;
			const report = message(child, () => stderr).catch((cause: Error) => {
				failure = cause;
			});
			const exit = once(child, "exit");
			child.send("exit");
			await exit;
			try {
				// message's exit listener precedes ours, so its rejection handler has already run.
				expect(failure).toBeInstanceOf(Error);
				expect(failure?.message).toContain("before-exit");
				expect(closed).toBe(false);
			} finally {
				control.end("release");
				await close;
				await report;
			}
			expect(failure?.message).toContain("after-exit");
		} finally {
			control.destroy();
		}
	});

	for (const runtime of ["node", "bun"]) {
		// senpi#4839: an independent gate holds the real Worker; wait results never fabricate readiness.
		it.each(["timed-out", "ok"])(
			`${runtime} rejects unready Worker after %s wait before reading the key`,
			async (result) => {
				const { child, stderr } = start(runtime, [`readiness-unready-${result}`]);
				const report = message(child, stderr);
				const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
				keyPipe(child, { unreadKey: true }).end(Buffer.alloc(32, 7));
				expect(await report).toMatchObject({
					type: "failure",
					error: expect.stringContaining("internal_key_unavailable"),
					startupSignal: 0,
					events: [],
					applicationStarted: false,
					descendants: 0,
					listeners: 0,
				});
				expect((await exit)[0]).toBe(1);
			},
		);

		// senpi#4853: a deadline Worker that never starts cannot bound the key read, so readiness is required before it.
		it(`${runtime} refuses an unready Worker before reading a key that never arrives`, async () => {
			const { child, stderr } = start(runtime, ["readiness-unready-timed-out"]);
			const report = message(child, stderr);
			const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
			// The key pipe stays open and sends nothing: only the readiness check can end this start.
			expect(await report).toMatchObject({
				type: "failure",
				error: expect.stringContaining("deadline worker not ready"),
				startupSignal: 0,
				applicationStarted: false,
			});
			keyPipe(child).end();
			expect((await exit)[0]).toBe(1);
		});

		it.each(["timed-out", "ok"])(`${runtime} accepts actual Worker readiness after %s wait`, async (result) => {
			const { child, stderr } = start(runtime, [`readiness-ready-${result}`]);
			const report = message(child, stderr);
			const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
			keyPipe(child).write(Buffer.alloc(32, 7));
			expect(await report).toMatchObject({
				type: "ready",
				startupSignal: 1,
				signalAtClose: 1,
				events: ["close", "release"],
				applicationStarted: true,
				descendants: 1,
				listeners: 1,
			});
			expect((await exit)[0]).toBe(0);
		});

		it.each([0, 7])(
			`${runtime} closes the key pipe and releases ready Worker after a %i-byte key`,
			async (length) => {
				const { child, stderr } = start(runtime, ["readiness-ready-ok"]);
				const report = message(child, stderr);
				const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
				keyPipe(child).end(Buffer.alloc(length, 7));
				expect(await report).toMatchObject({
					type: "failure",
					error: "internal_key_unavailable",
					startupSignal: 1,
					events: ["close", "release"],
					applicationStarted: false,
					descendants: 0,
					listeners: 0,
				});
				expect((await exit)[0]).toBe(1);
			},
		);

		it(`${runtime} leaves stdin alone and starts no descendant with the key pipe while the writer lives`, async () => {
			const { child, stderr } = start(runtime);
			const ready = message(child, stderr);
			keyPipe(child).write(Buffer.alloc(32, 7));
			const result = await ready;
			expect(result).toMatchObject({
				type: "ready",
				key: "07".repeat(32),
				stdinUntouched: true,
				descendantSawKeyFd: false,
			});
			expect(result).toHaveProperty("lifetime", process.platform === "darwin");
			if (process.platform === "linux") expect(stderr()).toContain("identity poll");
			const exit = once(child, "exit");
			child.send("exit");
			expect((await exit)[0]).toBe(0);
		});

		it.skipIf(process.platform !== "darwin")(`${runtime} delivers the reopened key pipe's EOF`, async () => {
			const { child, stderr } = start(runtime);
			const ready = message(child, stderr);
			keyPipe(child).write(Buffer.alloc(32, 7));
			await ready;
			const eof = message(child, stderr);
			const exit = once(child, "exit");
			keyPipe(child).end();
			expect(await eof).toEqual({ type: "eof" });
			expect((await exit)[0]).toBe(0);
		});

		it.each(["ENXIO", "ENOENT", "EACCES"])(
			`${runtime} still closes the key pipe after reopen failure %s`,
			async (errno) => {
				const { child, stderr } = start(runtime, ["fail-reopen", errno]);
				const ready = message(child, stderr);
				keyPipe(child).write(Buffer.alloc(32, 7));
				expect(await ready).toMatchObject({ stdinUntouched: true, descendantSawKeyFd: false, lifetime: false });
				expect(stderr()).toContain("identity poll");
			},
		);

		// senpi#4839: an open on another thread that lands right after the bootstrap closes a descriptor takes the lowest
		// free one. Startup must never need a descriptor back, so it cannot fail that way. The key is also offered the old
		// way (stdin plus a stale stdin flag): the bootstrap must read it from its own descriptor and leave fd 0 alone.
		it(`${runtime} starts when another open takes the descriptor it just closed`, async () => {
			const { child, stderr } = start(runtime, ["compete-open"], { SENPI_RPC_INTERNAL_KEY_STDIN: "1" });
			const ready = message(child, stderr);
			child.stdin?.write(Buffer.alloc(32, 9));
			keyPipe(child).write(Buffer.alloc(32, 7));
			expect(await ready).toMatchObject({
				type: "ready",
				key: "07".repeat(32),
				stdinUntouched: true,
				descendantSawKeyFd: false,
			});
			const exit = once(child, "exit");
			child.send("exit");
			expect((await exit)[0]).toBe(0);
		});

		it(`${runtime} refuses a missing key`, async () => {
			const { child, stderr } = start(runtime);
			const exit = once(child, "exit");
			keyPipe(child).end();
			expect((await exit)[0]).not.toBe(0);
			expect(stderr()).toContain("internal_key_unavailable");
		});

		it(`${runtime} bounds a missing key even while the writer stays open`, async () => {
			const { child, stderr } = start(runtime);
			const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
			expect((await exit)[0]).not.toBe(0);
			expect(stderr()).toContain("internal_key_unavailable");
		});
	}
});
