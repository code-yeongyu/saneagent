// allow: SIZE_OK — parity cases stay beside the live kernel harness they exercise.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { type BridgeHttpCallRequest, startBridgeServer } from "../src/bridge/http-server.ts";
import type { BridgeConnectionConfig, KernelToHostMessage } from "../src/bridge/protocol.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { type KernelSpawnOptions, PythonKernel } from "../src/kernels/py/kernel.ts";
import { defaultSpawn, PY_CONTROL_FD } from "../src/kernels/py/process.ts";
import { FakeChild, hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

describe("PythonKernel transport", () => {
	it("prelude speaks the loopback bridge server HTTP contract", async () => {
		const source = await readFile(new URL("../src/kernels/py/prelude.py", import.meta.url), "utf8");

		expect(source).toContain("/call");
		expect(source).toContain("/completion");
		expect(source).toContain('"callId"');
		expect(source).toContain('"opts"');
		expect(source).not.toContain('"kind": "tool"');
		expect(source).not.toContain('"kind": "completion"');
	});

	it("spawns the prelude without leaking bridge secrets through argv", async () => {
		const child = new FakeChild();
		const spawns: KernelSpawnOptions[] = [];
		const connection: BridgeConnectionConfig = { port: 4567, token: "secret-token" };
		const kernel = await PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "mock-session",
			cwd: process.cwd(),
			connection,
			spawnProcess: (options) => {
				spawns.push(options);
				return child;
			},
		});
		await kernel.close();

		expect(spawns).toHaveLength(1);
		expect(spawns[0]?.args.join(" ")).not.toContain(String(connection.port));
		expect(spawns[0]?.args.join(" ")).not.toContain(connection.token);
	});

	it("surfaces startup crashes as init failures", async () => {
		const child = new FakeChild({ autoReady: false, autoRun: false });
		const started = PythonKernel.start({
			interpreterPath: "python3",
			sessionId: "crash-session",
			cwd: process.cwd(),
			connection: { port: 1, token: "t" },
			startupTimeoutMs: 200,
			spawnProcess: () => child,
		});
		child.stderr.write("boom\n");
		child.finish(1, null);
		await expect(started).rejects.toThrow(/boom|exited/i);
	});
});

// Review of #5557: the control pipe is private by the spawn contract (process.ts), not made private by the kernel after
// it starts. A synthetic fixture, not the prelude: it reports what it was given and echoes one frame from the channel.
describe.skipIf(!(await hasPython3()) || process.platform === "win32")("Python kernel spawn contract (#2980)", () => {
	it("gives the interpreter the null device on stdin and the control pipe on its own descriptor", async () => {
		const fixture = [
			"import os, sys",
			"fd = int(os.environ['SENPI_PY_CONTROL_FD'])",
			"null = os.path.samestat(os.fstat(0), os.stat(os.devnull))",
			"line = os.fdopen(fd, 'r').readline().strip()",
			"print(f'{null}:{fd}:{line}', flush=True)",
		].join("\n");
		const child = defaultSpawn({ command: "python3", args: ["-c", fixture], cwd: process.cwd(), env: process.env });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		child.stdin.end("frame\n");
		await exited;
		expect(out.trim()).toBe(`True:${PY_CONTROL_FD}:frame`);
	});
});

describe.skipIf(!(await hasPython3()))("PythonKernel live", () => {
	it("gives a cell's child process EOF on stdin instead of the control pipe (#2980)", async () => {
		const kernel = await liveKernel();
		try {
			const child = await runCell(
				kernel,
				[
					"import subprocess, sys",
					"done = subprocess.run([sys.executable, '-c', 'import sys; print(repr(sys.stdin.read()))'],",
					"    capture_output=True, text=True, timeout=5)",
					"f'child:{done.returncode}:{done.stdout.strip()}'",
				].join("\n"),
			);
			expect(child).toMatchObject({ ok: true, valueRepr: expect.stringContaining("child:0:''") });

			const own = await runCell(kernel, "import sys\n'own:' + repr(sys.stdin.read())");
			expect(own).toMatchObject({ ok: true, valueRepr: expect.stringContaining("own:''") });
			await expect(runCell(kernel, "6 * 7")).resolves.toMatchObject({ ok: true, valueRepr: "42" });
		} finally {
			await kernel.close();
		}
	});

	it("persists state across cells and reset clears it", async () => {
		const kernel = await liveKernel();
		try {
			await runCell(kernel, "x = 1");
			await expect(runCell(kernel, "x + 1")).resolves.toMatchObject({ ok: true, valueRepr: "2" });
			await kernel.reset();
			await expect(runCell(kernel, "'x' in globals()")).resolves.toMatchObject({ ok: true, valueRepr: "False" });
		} finally {
			await kernel.close();
		}
	});

	it("supports top-level await and tracebacks", async () => {
		const kernel = await liveKernel();
		try {
			await expect(runCell(kernel, "import asyncio\nawait asyncio.sleep(0)\n42")).resolves.toMatchObject({
				ok: true,
				valueRepr: "42",
			});
			const failed = await runCell(kernel, "raise RuntimeError('kaput')");
			expect(failed, JSON.stringify(failed)).toMatchObject({
				ok: false,
				error: { stack: expect.stringContaining("RuntimeError: kaput") },
			});
		} finally {
			await kernel.close();
		}
	});

	it("translates shell escapes and keeps env state", async () => {
		// Given
		const messages: KernelToHostMessage[] = [];
		const kernel = await liveKernel({ onMessage: (message) => messages.push(message) });

		try {
			// When
			const result = await runCell(
				kernel,
				"!echo SHELL_OK\nenv('CM_ENV_ROUND_TRIP', 'V1'); print(env('CM_ENV_ROUND_TRIP'))",
			);

			// Then
			expect(result.ok).toBe(true);
			const stdout = messages
				.flatMap((message) => (message.type === "text" && message.stream === "stdout" ? [message.data] : []))
				.join("");
			expect(stdout).toContain("SHELL_OK");
			expect(stdout).toContain("V1");
			expect(messages).toContainEqual(
				expect.objectContaining({
					type: "status",
					event: { op: "env", key: "CM_ENV_ROUND_TRIP", value: "V1", action: "set" },
				}),
			);
		} finally {
			await kernel.close();
		}
	});

	it("calls host tools through the loopback bridge", async () => {
		const requests: BridgeHttpCallRequest[] = [];
		const server = await startBridgeServer({
			token: "bridge-token",
			onCall: async (request) => {
				requests.push(request);
				return { echoed: true, callId: request.callId };
			},
			onEmit: async () => {},
			onCompletion: async () => "unused",
		});
		const kernel = await PythonKernel.start({
			interpreterPath: (await createInterpreterDetector().detect("py")).ok ? "python3" : "python",
			sessionId: "tool-session",
			cwd: process.cwd(),
			connection: { port: server.port, token: server.token },
		});
		try {
			const result = await runCell(kernel, "tool.echo_tool({'q': 'hi'})");
			// On failure, show the whole cell result (its error and whether it timed out), not just ok:false (senpi#2619).
			expect(result, JSON.stringify(result)).toMatchObject({
				ok: true,
				valueRepr: expect.stringContaining("'echoed': True"),
			});
			expect(requests).toHaveLength(1);
			expect(requests[0]?.toolName).toBe("echo_tool");
			// Strict equality: the prelude must forward args verbatim — no injected
			// harness fields (e.g. omp's `i` intent key) that strict tool schemas
			// (additionalProperties: false) would reject at executeTool validation.
			expect(requests[0]?.args).toEqual({ q: "hi" });
			expect(requests[0]?.callId).toMatch(/^py-/);
		} finally {
			await kernel.close();
			await server.close();
		}
	});

	// senpi#2619: the bridge is a loopback call. urllib's default opener honors proxy settings (the
	// environment everywhere, the registry on Windows), so a configured proxy must never carry it.
	it("reaches the loopback bridge even when a proxy is configured", async () => {
		const requests: BridgeHttpCallRequest[] = [];
		const server = await startBridgeServer({
			token: "proxy-token",
			onCall: async (request) => {
				requests.push(request);
				return { echoed: true };
			},
			onEmit: async () => {},
			onCompletion: async () => "unused",
		});
		const kernel = await PythonKernel.start({
			interpreterPath: (await createInterpreterDetector().detect("py")).ok ? "python3" : "python",
			sessionId: "proxy-session",
			cwd: process.cwd(),
			connection: { port: server.port, token: server.token },
			env: {
				...process.env,
				HTTP_PROXY: "http://127.0.0.1:9",
				http_proxy: "http://127.0.0.1:9",
				NO_PROXY: "",
				no_proxy: "",
			},
		});
		try {
			const result = await runCell(kernel, "tool.echo_tool({'q': 'via-loopback'})");
			expect(result, JSON.stringify(result)).toMatchObject({
				ok: true,
				valueRepr: expect.stringContaining("'echoed': True"),
			});
			expect(requests).toHaveLength(1);
		} finally {
			await kernel.close();
			await server.close();
		}
	});

	it("sends completions to the bridge completion route", async () => {
		const completions: { readonly prompt: string; readonly opts?: unknown }[] = [];
		const server = await startBridgeServer({
			token: "completion-token",
			onCall: async () => "unused",
			onEmit: async () => {},
			onCompletion: async (request) => {
				completions.push({ prompt: request.prompt, opts: request.opts });
				return "completion-ok";
			},
		});
		const kernel = await PythonKernel.start({
			interpreterPath: (await createInterpreterDetector().detect("py")).ok ? "python3" : "python",
			sessionId: "completion-session",
			cwd: process.cwd(),
			connection: { port: server.port, token: server.token },
		});
		try {
			const result = await runCell(kernel, "completion('Say hi', temperature=0)");
			expect(result, JSON.stringify(result)).toMatchObject({ ok: true, valueRepr: "'completion-ok'" });
			expect(completions).toEqual([{ prompt: "Say hi", opts: { temperature: 0 } }]);
		} finally {
			await kernel.close();
			await server.close();
		}
	});
	it("uses the bridge pool width and preserves input order under controlled jitter", async () => {
		const markerReceived = Promise.withResolvers<void>();
		const markerReply = Promise.withResolvers<string>();
		const firstHolds = Promise.withResolvers<void>();
		const held = new Map<number, (value: number | PromiseLike<number>) => void>();
		let releaseAdditionalHolds = false;
		const server = await startBridgeServer({
			token: "parallel-width-token",
			onCall: async (request) => {
				if (request.toolName === "marker") {
					markerReceived.resolve();
					return await markerReply.promise;
				}
				if (request.toolName !== "hold") throw new Error(`unexpected tool call: ${request.toolName}`);
				if (
					typeof request.args !== "object" ||
					request.args === null ||
					Array.isArray(request.args) ||
					!("index" in request.args) ||
					typeof request.args.index !== "number"
				) {
					throw new Error("hold requires a numeric index");
				}
				const index = request.args.index;
				if (releaseAdditionalHolds) return index;
				const deferred = Promise.withResolvers<number>();
				held.set(index, deferred.resolve);
				if (held.size === 2) firstHolds.resolve();
				return await deferred.promise;
			},
			onEmit: async () => undefined,
			onCompletion: async () => "unused",
		});
		const detected = await createInterpreterDetector().detect("py");
		if (!detected.ok) throw new Error("python unavailable");
		const connection = { port: server.port, token: server.token, parallelPoolWidth: 2 };
		const kernel = await PythonKernel.start({
			interpreterPath: detected.path,
			sessionId: "parallel-width",
			cwd: process.cwd(),
			connection,
		});
		try {
			// Given: a two-worker pool whose first wave is held by the bridge.
			const run = kernel.run({
				cellId: "parallel-width",
				code: `from threading import Lock
active = 0
active_lock = Lock()
def work(index):
    global active
    with active_lock:
        active += 1
        if active > 2:
            raise RuntimeError("pool width exceeded")
        if active == 2:
            tool.marker({})
    value = tool.hold({"index": index})
    with active_lock:
        active -= 1
    return value
parallel([lambda index=index: work(index) for index in range(4)])`,
				timeoutMs: 3_000,
			});

			// When: the first wave is released in reverse completion order.
			await markerReceived.promise;
			markerReply.resolve("marker");
			await firstHolds.promise;
			expect([...held.keys()].sort((left, right) => left - right)).toEqual([0, 1]);
			releaseAdditionalHolds = true;
			const releaseOne = held.get(1);
			const releaseZero = held.get(0);
			if (!releaseOne || !releaseZero) throw new Error("missing first-wave hold");
			releaseOne(1);
			releaseZero(0);

			// Then: the bounded pool completes every thunk while retaining input order.
			await expect(run).resolves.toMatchObject({ ok: true, valueRepr: "[0, 1, 2, 3]" });
		} finally {
			await kernel.close();
			await server.close();
		}
	});

	// senpi#8026: parity with the JS kernel; every thunk settles and one error lists each outcome in input order.
	it("reports every parallel outcome in input order after every worker settles", async () => {
		const kernel = await liveKernel();
		try {
			// Given: a lower-index thunk waiting for a higher-index thunk to fail, and one that succeeds.
			const result = await runCell(
				kernel,
				`from threading import Event
gate = Event()
def low():
    gate.wait()
    raise ValueError("idx0")
def high():
    gate.set()
    raise ValueError("idx2")
parallel([low, lambda: "done-1", high])`,
			);

			// When: both failing thunks raise in controlled opposite completion order.
			// Then: the cell error names each item's outcome in input order.
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.name).toBe("ParallelError");
				expect(result.error.message.split("\n")).toEqual([
					"parallel(): 2 of 3 thunks failed",
					"[0] failed: ValueError: idx0",
					"[1] ok: 'done-1'",
					"[2] failed: ValueError: idx2",
				]);
			}
		} finally {
			await kernel.close();
		}
	});

	it("exposes the settled parallel results on the error and returns the plain list when all succeed", async () => {
		const kernel = await liveKernel();
		try {
			const result = await runCell(
				kernel,
				`ok = parallel([lambda: 1, lambda: "two"])
try:
    parallel([lambda: "kept", lambda: 1 / 0])
except Exception as error:
    settled = [(r["status"], r.get("value", type(r.get("reason")).__name__)) for r in error.results]
(ok, settled)`,
			);

			expect(result).toMatchObject({
				ok: true,
				valueRepr: "([1, 'two'], [('fulfilled', 'kept'), ('rejected', 'ZeroDivisionError')])",
			});
		} finally {
			await kernel.close();
		}
	});

	it("keeps every pipeline stage behind the preceding stage barrier", async () => {
		const kernel = await liveKernel();
		try {
			// Given: stages that record deterministic logical timestamps in the cell.
			const result = await runCell(
				kernel,
				`logical_time = 0
stage_one_ends = []
stage_two_starts = []
def stage_one(value):
    global logical_time
    logical_time += 1
    stage_one_ends.append(logical_time)
    return value
def stage_two(value):
    global logical_time
    logical_time += 1
    stage_two_starts.append(logical_time)
    return value
values = pipeline([0, 1, 2], stage_one, stage_two)
values == [0, 1, 2] and min(stage_two_starts) >= max(stage_one_ends)`,
			);

			// When: the pipeline executes both stages.
			// Then: every stage-two timestamp follows the final stage-one timestamp.
			expect(result).toMatchObject({ ok: true, valueRepr: "True" });
		} finally {
			await kernel.close();
		}
	});
});
