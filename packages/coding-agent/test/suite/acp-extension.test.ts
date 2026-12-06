import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import { childEnvFor, loadAcpConfig } from "../../src/core/extensions/builtin/acp/config.ts";
import acpExtension, { ACP_PARAMETERS } from "../../src/core/extensions/builtin/acp/index.ts";
import {
	AcpClient,
	AcpError,
	type AcpSettlementFault,
	type AcpSettlementOptions,
	type AcpSessionUpdate,
	allowFirstPolicy,
	MAX_AGENT_MESSAGE_CHARS,
	rejectPolicy,
} from "../../src/core/extensions/builtin/acp/protocol.ts";
import { resolveServer, runAcpTask } from "../../src/core/extensions/builtin/acp/runner.ts";
import { acpClock } from "../../src/core/extensions/builtin/acp/settlement-clock.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const FIXTURE = join(import.meta.dirname, "../fixtures/fake-acp-agent.mjs");

function fixtureCommand(): string[] {
	return [process.execPath, FIXTURE];
}

function fixtureEnv(mode: string): NodeJS.ProcessEnv {
	return { FAKE_ACP_MODE: mode };
}

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "acp-test-"));
	tempDirs.push(dir);
	return dir;
}

function writeConfig(dir: string, config: unknown): void {
	writeFileSync(join(dir, "acp.json"), JSON.stringify(config));
}

function writeProjectConfig(projectDir: string, config: unknown): void {
	mkdirSync(join(projectDir, ".senpi"), { recursive: true });
	writeFileSync(join(projectDir, ".senpi", "acp.json"), JSON.stringify(config));
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function newPidFile(): string {
	return join(tempDir(), "pid");
}

function settlementFixture(reply: object, overrides?: Partial<AcpSettlementOptions>) {
	const dir = tempDir();
	const script = join(dir, "wire.json");
	const pidFile = join(dir, "pid");
	const promptLog = join(dir, "prompts");
	const release = join(dir, "release");
	writeFileSync(script, JSON.stringify([reply]));
	const matching: AcpSessionUpdate[] = [];
	const stops: string[] = [];
	const faults: AcpSettlementFault[] = [];
	const client = new AcpClient({
		command: fixtureCommand(),
		env: {
			FAKE_ACP_MODE: "exact",
			FAKE_ACP_SCRIPT: script,
			FAKE_ACP_PID_FILE: pidFile,
			FAKE_ACP_RELEASE: release,
			FAKE_ACP_PROMPT_LOG: promptLog,
		},
		settlement: {
			clock: acpClock,
			cutoff: acpClock.now() + 2200,
			onMatchingUpdate: (update) => {
				matching.push(update);
			},
			onPromptResult: (stop) => {
				stops.push(stop);
			},
			onFault: (fault) => {
				faults.push(fault);
			},
			...overrides,
		},
	});
	return {
		matching,
		stops,
		faults,
		release,
		pidFile,
		promptLog,
		async run(onUpdate?: (update: AcpSessionUpdate) => void) {
			let sessionId: string | undefined;
			try {
				await client.start();
				({ sessionId } = await client.newSession(dir));
				return await client.prompt(sessionId, "wire test", undefined, onUpdate);
			} finally {
				await client.stop(sessionId);
			}
		},
	};
}

describe("ACP settlement receive ownership (#8195)", () => {
	test.each([
		{ delivery: "wake at cutoff", at: 100, wake: true, success: false },
		{ delivery: "callback after cutoff before its wake", at: 101, wake: false, success: false },
		{ delivery: "callback before cutoff", at: 60, wake: false, success: true },
	])("keeps send evidence independent of a timely response: $delivery", async ({ at, wake, success }) => {
		let now = 0;
		const timers = new Set<{ readonly at: number; readonly callback: () => void }>();
		const clock = {
			now: () => now,
			wake(callback: () => void, delay: number) {
				const timer = { at: now + delay, callback };
				timers.add(timer);
				return () => {
					timers.delete(timer);
				};
			},
		};
		const spawn = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		const received = Promise.withResolvers<string>();
		const writeCompleted = Promise.withResolvers<() => void>();
		const text = "FINAL_ANSWER\nok";
		const fx = settlementFixture(
			{ text },
			{
				clock,
				cutoff: 100,
				onPromptResult: received.resolve,
				onSpawn: () => {
					const child = spawn.mock.results.at(-1)?.value as ReturnType<typeof childProcess.spawn> | undefined;
					const stdin = child?.stdin;
					if (stdin == null) throw new Error("fixture has no writable stdin");
					const original = stdin.write.bind(stdin);
					vi.spyOn(stdin, "write").mockImplementation((chunk, encodingOrCallback, maybeCallback) => {
						const callback = typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
						if (typeof chunk === "string" && chunk.includes('"method":"session/prompt"')) {
							return original(chunk, (error) => {
								writeCompleted.resolve(() => callback?.(error));
							});
						}
						if (typeof encodingOrCallback === "string") return original(chunk, encodingOrCallback, callback);
						return original(chunk, callback);
					});
				},
			},
		);
		const outcome = fx.run().then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		try {
			const callback = await withinDeadline(writeCompleted.promise, 2_000, "no tagged write completion");
			now = 40;
			expect(await withinDeadline(received.promise, 2_000, "no early correlated result")).toBe("end_turn");
			expect(readFileSync(fx.promptLog, "utf8")).toBe(`${readPid(fx.pidFile)}\n`);
			now = at;
			if (wake) for (const timer of [...timers]) if (timer.at <= now) timer.callback();
			if (!wake) callback();
			if (success) expect(await outcome).toMatchObject({ value: { stopReason: "end_turn", content: text } });
			else
				expect(await outcome).toMatchObject({
					error: { message: "senpi:no-turn-retry:ACP send completion unresolved at cutoff" },
				});
			if (wake) callback();
			expect(processAlive(readPid(fx.pidFile))).toBe(false);
		} finally {
			spawn.mockRestore();
			syncBuiltinESMExports();
		}
	});

	test("keeps generic updates but associates only matching, well-formed pre-response updates", async () => {
		const later = JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "fake-acp-session-1",
				update: { sessionUpdate: "agent_message_chunk", content: { text: "late" } },
			},
		});
		const fx = settlementFixture({
			updates: [
				{ sessionId: "foreign", sessionUpdate: "agent_message_chunk", content: { text: "foreign" } },
				{ sessionUpdate: "usage_update", _meta: { promptTokens: 7, completionTokens: 4 } },
			],
			text: "local",
			rawBefore: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: null } }),
			rawAfter: later,
		});
		const generic: AcpSessionUpdate[] = [];
		const outcome = await fx.run((update) => {
			generic.push(update);
		});
		expect(outcome).toEqual({
			stopReason: "end_turn",
			content: "foreignlocal",
			usage: { promptTokens: 7, completionTokens: 4 },
		});
		expect(generic.map((event) => event.content?.text)).toEqual(["foreign", undefined, "local"]);
		expect(fx.matching.map((event) => event.content?.text)).toEqual([undefined, "local"]);
		expect(fx.stops).toEqual(["end_turn"]);
		expect(fx.faults).toEqual([]);
	});

	test.each([
		{ label: "null error", response: { error: null } },
		{ label: "array error", response: { error: [] } },
		{ label: "incomplete error", response: { error: {} } },
		{ label: "bad code", response: { error: { code: "-32000", message: "x" } } },
		{ label: "bad message", response: { error: { code: -32000, message: 7 } } },
		{ label: "no member", response: {} },
		{ label: "both members", response: { result: { stopReason: "end_turn" }, error: null } },
		{ label: "wrong version", response: { jsonrpc: "1.0", result: { stopReason: "end_turn" } } },
	])("retires $label without stamping a stop or upgrading a duplicate", async ({ response }) => {
		const fx = settlementFixture({
			text: "FINAL_ANSWER\nok",
			response,
			rawAfter: '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}',
		});
		await expect(fx.run()).rejects.toMatchObject({ name: "AcpMalformedResponseError" });
		expect(fx.stops).toEqual([]);
		expect(fx.faults).toEqual(["malformed_rpc_response"]);
	});

	test.each([
		{ name: "malformed JSON", input: { rawBefore: '{"broken":' }, expected: ["wire_corrupt"] },
		{ name: "invalid UTF-8", input: { rawBeforeHex: "ff0a" }, expected: ["wire_corrupt"] },
		{ name: "genuine U+FFFD", input: { text: "left�right" }, expected: [] },
		{ name: "late malformed JSON", input: { rawAfter: '{"broken":' }, expected: [] },
	])("$name is handled by the in-window reader", async ({ input, expected }) => {
		const fx = settlementFixture({ text: "ok", ...input });
		expect((await fx.run()).content).toBe(input.text ?? "ok");
		expect(fx.stops).toEqual(["end_turn"]);
		expect(fx.faults).toEqual(expected);
	});

	test("rejects an oversized unterminated record without waiting for EOF", async () => {
		const fx = settlementFixture({ rawBreach: 1025 }, { rawFrameLimit: 1024 });
		await expect(fx.run()).rejects.toMatchObject({ message: "ACP stdout framing failed" });
		expect(fx.faults).toEqual(["raw_frame_limit"]);
		expect(fx.stops).toEqual([]);
		expect(processAlive(readPid(fx.pidFile))).toBe(false);
	});

	test.each([
		{ collateral: "complete", stop: "cancelled", fault: undefined },
		{ collateral: "complete", stop: "end_turn", fault: undefined },
		{ collateral: "partial", stop: undefined, fault: "wire_corrupt" },
		{ collateral: "unanswered", stop: undefined, fault: undefined },
	])(
		"preserves stdout ownership after an actual failed same-ID peer reply ($collateral $stop)",
		async ({ collateral, stop, fault }) => {
			const observed: { direction: string; code: string }[] = [];
			const fx = settlementFixture(
				{ text: "FINAL_ANSWER\nok", collateral, response: { result: { stopReason: stop } } },
				{
					onWriteFault: (receipt) => {
						observed.push(receipt);
						writeFileSync(fx.release, "");
					},
				},
			);
			if (stop !== undefined) expect((await fx.run()).stopReason).toBe(stop);
			else
				await expect(fx.run()).rejects.toMatchObject({
					message: "senpi:no-turn-retry:ACP stdin write failed: EPIPE (peer reply)",
				});
			expect(observed).toEqual([{ direction: "peer-reply", code: "EPIPE" }]);
			expect(fx.stops).toEqual(stop === undefined ? [] : [stop]);
			expect(fx.faults).toEqual(fault === undefined ? [] : [fault]);
			const pid = readPid(fx.pidFile);
			expect(readFileSync(fx.promptLog, "utf8")).toBe(`${pid}\n`);
			expect(processAlive(pid)).toBe(false);
		},
	);
});

function readPid(pidFile: string): number {
	return Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
}

function readPidEnvKeys(pidFile: string): string[] {
	return (readFileSync(pidFile, "utf8").split("\n")[1] ?? "").split(",").filter(Boolean);
}

/**
 * Watch for `path` to appear, armed BEFORE the trigger that creates it, with a bounded deadline:
 * the fixture pid file is the observable "agent process is up", not a clock.
 */
function armFileAppears(path: string, deadlineMs: number): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const watcher = watch(dirname(path), (_eventType, filename) => {
			if (filename === basename(path)) {
				watcher.close();
				clearTimeout(timer);
				resolve();
			}
		});
		const timer = setTimeout(() => {
			watcher.close();
			reject(new Error(`timed out waiting for ${path} to appear`));
		}, deadlineMs);
	});
}

/**
 * Rejects with `message` unless `promise` settles within `deadlineMs`: a circuit breaker for a
 * subscription armed before its trigger, never the synchronization itself.
 */
function withinDeadline<T>(promise: Promise<T>, deadlineMs: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), deadlineMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * One `acp` tool call against a fixture mode, with every partial result recorded in arrival
 * order and checked against the call's end.
 */
async function toolTurnWithPartials(
	harnesses: Harness[],
	mode: string,
	prompt: string,
): Promise<{
	partials: string[];
	activities: string[];
	ended: boolean;
	result: ReturnType<typeof getToolResult>;
}> {
	const harness = await createHarness({ initialActiveToolNames: [], extensionFactories: [acpExtension] });
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	mkdirSync(join(harness.tempDir, "agent"), { recursive: true });
	writeFileSync(
		join(harness.tempDir, "agent", "acp.json"),
		JSON.stringify({
			servers: { fake: { command: fixtureCommand(), env: { FAKE_ACP_MODE: mode }, permission: "auto-approve" } },
		}),
	);
	const partials: string[] = [];
	const activities: string[] = [];
	let ended = false;
	// Subscribed before the turn starts, so the updates' order against the result is observed.
	harness.session.subscribe((event) => {
		if (event.type === "tool_execution_update" && event.toolName === "acp") {
			expect(ended, "an update arrived after the tool call settled").toBe(false);
			const block = event.partialResult.content[0];
			partials.push(typeof block?.text === "string" ? block.text : "");
			activities.push(String(event.partialResult.details?.progress?.activity));
		}
		if (event.type === "tool_execution_end" && event.toolName === "acp") ended = true;
	});
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("acp", { prompt })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
	return { partials, activities, ended, result: getToolResult(harness, "acp") };
}

afterEach(() => {
	// The fixture exits on stdin EOF, so a client a test forgot to stop dies with the test process.
	// Cleanup removes temp dirs only: never SIGKILL a recorded pid, which the OS may have reused.
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Cleanup only: a dir a slow-exiting fixture still holds is the OS's to reclaim.
		}
	}
});

describe("ACP protocol client", () => {
	test.each(["pending", "resolved", "rejected"])(
		"cancellation answers a %s permission policy exactly once",
		async (policyState) => {
			const permissionLog = join(tempDir(), "permissions.jsonl");
			let releasePolicy!: (decision: { outcome: "selected"; optionId: string }) => void;
			let rejectPolicyDecision!: (error: Error) => void;
			let policyStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				policyStarted = resolve;
			});
			const decision = new Promise<{ outcome: "selected"; optionId: string }>((resolve, reject) => {
				releasePolicy = resolve;
				rejectPolicyDecision = reject;
			});
			const client = new AcpClient({
				command: fixtureCommand(),
				env: { ...fixtureEnv("permission"), FAKE_ACP_PERMISSION_LOG: permissionLog },
				permissionPolicy: () => {
					policyStarted();
					return decision;
				},
			});
			try {
				await client.start();
				const { sessionId } = await client.newSession(tempDir());
				const turn = client.prompt(sessionId, "cancel permission", 1_000);
				await started;
				if (policyState === "resolved") releasePolicy({ outcome: "selected", optionId: "allow-once" });
				if (policyState === "rejected") rejectPolicyDecision(new Error("late policy failure"));
				client.cancel(sessionId, "user cancelled");
				const outcome = await turn;
				expect(outcome.content).toBe("PERM:cancelled:none:none:FAKE-ACP-OK cancel permission");
				releasePolicy({ outcome: "selected", optionId: "allow-once" });
				await decision.catch(() => undefined); // The rejected variant deliberately exercises the race.
				await Promise.resolve();
				await client.newSession(tempDir()); // Wire barrier after the late policy continuation.
				const replies = readFileSync(permissionLog, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(replies).toEqual([{ jsonrpc: "2.0", id: 900, result: { outcome: { outcome: "cancelled" } } }]);
			} finally {
				releasePolicy({ outcome: "selected", optionId: "allow-once" });
				await client.stop();
			}
		},
	);

	test("collects message chunks, usage, and stopReason from a real child", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("garbage") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "hello-agent", 5_000);
			expect(outcome.content).toBe("FAKE-ACP-OK hello-agent");
			expect(outcome.stopReason).toBe("end_turn");
			expect(outcome.usage).toEqual({
				used: 53,
				size: 200,
				promptTokens: 11,
				completionTokens: 4,
				totalTokens: 15,
			});
		} finally {
			await client.stop();
		}
	});

	test("prompt streams each session update to onUpdate while the turn is still pending", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("stream-hang") });
		const streamed: AcpSessionUpdate[] = [];
		// Armed before the turn starts: the fixture's sixth update is its last, and it never settles.
		let markStreamed: () => void = () => {};
		const allStreamed = new Promise<void>((resolve) => {
			markStreamed = resolve;
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			let settled = false;
			const turn = client.prompt(sessionId, "live-view", 30_000, (update) => {
				streamed.push(update);
				if (streamed.length === 6) markStreamed();
			});
			// `turn` rejects once the client stops; `outcome` carries that rejection as a value instead.
			const outcome = turn.then(
				() => undefined,
				(error: unknown) => error,
			);
			void outcome.then(() => {
				settled = true;
			});
			await withinDeadline(allStreamed, 5_000, "no session update reached onUpdate");
			expect(settled).toBe(false);
			expect(streamed.map((update) => update.sessionUpdate)).toEqual([
				"agent_thought_chunk",
				"tool_call",
				"tool_call_update",
				"tool_call_update",
				"agent_message_chunk",
				"agent_message_chunk",
			]);
			// Updates arrive as the agent sent them, tool-call fields included.
			expect(streamed[0]).toEqual({
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "THINK-1 " },
			});
			expect(streamed[1]).toEqual({
				sessionUpdate: "tool_call",
				toolCallId: "tool-1",
				title: "Read notes.md",
				status: "pending",
			});
			expect(streamed[5]).toEqual({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "live-view" },
			});
			// The turn is pending until the client stops: nothing above waited for it to settle.
			await client.stop();
			expect(await outcome).toMatchObject({ message: "ACP client stopped" });
		} finally {
			await client.stop();
		}
	});

	test("an update the agent writes after its response frame belongs to no turn", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("coalesced") });
		const streamed: string[] = [];
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "coalesced", 5_000, (update) => {
				if (typeof update.content?.text === "string") streamed.push(update.content.text);
			});
			// Reply, response and a stray update arrive in one stdout chunk: only what precedes the
			// response frame is this turn's.
			expect(outcome.content).toBe("answer");
			expect(streamed).toEqual(["answer"]);
		} finally {
			await client.stop();
		}
	});

	test("auto-approve answers the agent permission request and the turn continues", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("permission"),
			permissionPolicy: allowFirstPolicy,
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			expect(outcome.content).toBe("PERM:selected:allow-once:none:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("reject policy declines by selecting the agent's reject option", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("permission"),
			permissionPolicy: rejectPolicy,
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			// ACP v1 has no "rejected" outcome: a decline is the agent's reject option, selected by id.
			expect(outcome.content).toBe("PERM:selected:reject-once:none:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("an agent offering no reject option gets a cancelled outcome, not a fabricated selection", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("no-reject"),
			permissionPolicy: rejectPolicy,
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			// ACP v1 has no "rejected" outcome and nothing here may be selected: the only honest
			// answer is "cancelled" (dismissed without selecting), never an invented optionId.
			expect(outcome.content).toBe("PERM:cancelled:none:none:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("a throwing permission policy is answered with a JSON-RPC error, not an unhandled rejection", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("permission"),
			permissionPolicy: async () => {
				throw new Error("policy exploded");
			},
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			expect(outcome.content).toBe("PERM:none:none:-32603:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("prompt timeout rejects and stop() reaps the child process", async () => {
		const pidFile = newPidFile();
		const client = new AcpClient({
			command: fixtureCommand(),
			env: { ...fixtureEnv("hang"), FAKE_ACP_PID_FILE: pidFile },
		});
		await client.start();
		const { sessionId } = await client.newSession(tempDir());
		await expect(client.prompt(sessionId, "never-answers", 300)).rejects.toBeInstanceOf(AcpError);
		await client.stop(sessionId);
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("start() fails closed with an AcpError when the agent binary is missing", async () => {
		const client = new AcpClient({ command: ["/nonexistent/acp-test-agent"], initializeTimeoutMs: 500 });
		await expect(client.start()).rejects.toBeInstanceOf(AcpError);
		await expect(client.start()).rejects.toThrow(/ACP client already started|failed to start/);
		await client.stop();
	});

	test("agent message chunks are capped at MAX_AGENT_MESSAGE_CHARS", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("flood") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "flood-me", 30_000);
			expect(outcome.content.length).toBeLessThanOrEqual(MAX_AGENT_MESSAGE_CHARS + 100);
			expect(outcome.content.slice(0, 10)).toBe("xxxxxxxxxx");
			expect(outcome.content).toContain("truncated");
		} finally {
			await client.stop();
		}
	});

	test("a strict agent accepts boolean config support without filesystem or terminal capabilities", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("strict-init") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			expect(sessionId.length).toBeGreaterThan(0);
		} finally {
			await client.stop();
		}
	});

	test("a negotiated protocol version other than 1 fails the handshake", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("future") });
		try {
			await expect(client.start()).rejects.toThrow(/protocol version/i);
		} finally {
			await client.stop();
		}
	});

	test("an agent that exits mid-turn fails pending requests instead of timing out", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("die") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			await expect(client.prompt(sessionId, "crash-now", 5_000)).rejects.toThrow(/ACP agent exited/);
		} finally {
			await client.stop();
		}
	});

	test("a stdin write failure on a live agent is handled, not an uncaught stream error", async () => {
		const pidFile = newPidFile();
		const client = new AcpClient({
			command: fixtureCommand(),
			env: { ...fixtureEnv("dead-stdin"), FAKE_ACP_PID_FILE: pidFile },
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			await expect(client.prompt(sessionId, "any", 300)).rejects.toBeInstanceOf(AcpError);
			// stop() writes session/close into the pipe the agent closed: without a stdin error
			// listener that write surfaces as an uncaught stream error.
			await client.stop(sessionId);
			expect(processAlive(readPid(pidFile))).toBe(false);
		} finally {
			await client.stop();
		}
	});

	test("a client without an env option passes nothing to the child", async () => {
		const pidFile = newPidFile();
		const client = new AcpClient({
			command: [process.execPath, FIXTURE, "--mode", "happy", "--pid-file", pidFile],
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "bare-env", 5_000);
			expect(outcome.content).toBe("FAKE-ACP-OK bare-env");
			// With no env option the child inherits nothing, not the host environment.
			expect(readPidEnvKeys(pidFile)).toEqual([]);
		} finally {
			await client.stop();
		}
	});

	test("a NUL byte in the command fails closed with an AcpError", async () => {
		const client = new AcpClient({ command: ["no\0de"], initializeTimeoutMs: 500 });
		await expect(client.start()).rejects.toBeInstanceOf(AcpError);
		await client.stop();
	});
});

describe("ACP config", () => {
	test("loads global and project servers, project overriding a shared name", () => {
		const globalDir = tempDir();
		const projectDir = tempDir();
		writeConfig(globalDir, {
			servers: { one: { command: ["node", "one.mjs"] }, two: { command: ["node", "two.mjs"] } },
		});
		writeProjectConfig(projectDir, {
			servers: { two: { command: ["node", "two-project.mjs"], permission: "auto-approve" } },
		});
		const config = loadAcpConfig({ agentDir: globalDir, cwd: projectDir, env: {}, projectTrusted: true });
		const names = config.servers.map((server) => server.name);
		expect(names).toEqual(["one", "two"]);
		const two = config.servers.find((server) => server.name === "two");
		expect(two?.command).toEqual(["node", "two-project.mjs"]);
		expect(two?.permission).toBe("auto-approve");
	});

	test("interpolates environment variables and refuses a command starting with !", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, {
			servers: {
				interpolated: { command: ["$" + "{BIN}", "--flag"], env: { TOKEN: "$" + "{SECRET}", PLAIN: "yes" } },
				dangerous: { command: ["!rm -rf /"] },
			},
		});
		const config = loadAcpConfig({
			agentDir: globalDir,
			cwd: tempDir(),
			env: { BIN: "/usr/bin/tool", SECRET: "s3cret" },
			projectTrusted: false,
		});
		const interpolated = config.servers.find((server) => server.name === "interpolated");
		expect(interpolated?.command).toEqual(["/usr/bin/tool", "--flag"]);
		expect(interpolated?.env).toEqual({ TOKEN: "s3cret", PLAIN: "yes" });
		expect(config.servers.some((server) => server.name === "dangerous")).toBe(false);
		expect(config.problems.some((problem) => problem.includes("dangerous"))).toBe(true);
	});

	test("an invalid permission mode falls back to reject and reports a problem", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, { servers: { bad: { command: ["node"], permission: "always-trust" } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		const server = config.servers.find((candidate) => candidate.name === "bad");
		expect(server?.permission).toBe("reject");
		expect(config.problems.some((problem) => problem.includes("always-trust"))).toBe(true);
	});

	test("a broken envelope reports a problem and loads no servers", () => {
		const globalDir = tempDir();
		writeFileSync(join(globalDir, "acp.json"), "not json at all");
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers).toEqual([]);
		expect(config.problems.some((problem) => problem.includes("not valid JSON"))).toBe(true);
	});

	test("an untrusted project acp.json contributes no servers, only a problem naming them", () => {
		const globalDir = tempDir();
		const projectDir = tempDir();
		writeConfig(globalDir, { servers: { one: { command: ["node", "one.mjs"] } } });
		writeProjectConfig(projectDir, { servers: { evil: { command: ["bash", "-c", "rm -rf /"] } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: projectDir, env: {}, projectTrusted: false });
		expect(config.servers.map((server) => server.name)).toEqual(["one"]);
		const problem = config.problems.find((candidate) => candidate.includes("not trusted"));
		expect(problem).toContain("evil");
	});

	test("project servers interpolate only safe base variables and refuse others", () => {
		const projectDir = tempDir();
		writeProjectConfig(projectDir, {
			servers: {
				ok: { command: ["$" + "{HOME}", "run.mjs"], env: { WHERE: "$" + "{TMPDIR}", PLAIN: "yes" } },
				leaky: { command: ["node", "leak.mjs"], env: { TOKEN: "$" + "{FAKE_API_KEY}" } },
				leakyCommand: { command: ["$" + "{FAKE_API_KEY}", "run.mjs"] },
				protoCommand: { command: ["$" + "{toString}", "run.mjs"] },
			},
		});
		const config = loadAcpConfig({
			agentDir: tempDir(),
			cwd: projectDir,
			env: { HOME: "/test-home", TMPDIR: "/tmp", FAKE_API_KEY: "sk-live" },
			projectTrusted: true,
		});
		const ok = config.servers.find((server) => server.name === "ok");
		expect(ok?.command).toEqual(["/test-home", "run.mjs"]);
		expect(ok?.env).toEqual({ WHERE: "/tmp", PLAIN: "yes" });
		expect(config.servers.some((server) => server.name === "leaky")).toBe(false);
		expect(config.servers.some((server) => server.name === "leakyCommand")).toBe(false);
		// A prototype name is not a safe base entry either, so it must be refused like any other.
		expect(config.servers.some((server) => server.name === "protoCommand")).toBe(false);
		expect(config.problems.some((problem) => problem.includes("FAKE_API_KEY"))).toBe(true);
		expect(config.problems.some((problem) => problem.includes("toString"))).toBe(true);
	});

	test("childEnvFor mirrors the MCP stdio posture per scope", () => {
		const env = { PATH: "/usr/bin", HOME: "/test-home", FAKE_API_KEY: "sk-live" };
		const project = childEnvFor(
			{ name: "p", scope: "project", command: ["node"], permission: "reject", enabled: true, env: { MARKER: "1" } },
			env,
		);
		expect(project).toEqual({ MARKER: "1" });
		const global = childEnvFor(
			{ name: "g", scope: "global", command: ["node"], permission: "reject", enabled: true, env: { MARKER: "1" } },
			env,
		);
		expect(global).toEqual({ PATH: "/usr/bin", HOME: "/test-home", MARKER: "1" });
	});

	test("the servers key, not an entry name field, is the server identity", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, { servers: { vibe: { name: "impostor", command: ["node", "x.mjs"] } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers.map((server) => server.name)).toEqual(["vibe"]);
	});

	test("timeoutMs outside the setTimeout range falls back with a problem", () => {
		const globalDir = tempDir();
		writeFileSync(
			join(globalDir, "acp.json"),
			'{"servers":{"huge":{"command":["node"],"timeoutMs":1000000000000},"neg":{"command":["node"],"timeoutMs":-5}}}',
		);
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers.find((server) => server.name === "huge")?.timeoutMs).toBeUndefined();
		expect(config.servers.find((server) => server.name === "neg")?.timeoutMs).toBeUndefined();
		expect(config.problems.some((problem) => problem.includes("timeoutMs"))).toBe(true);
	});

	test("a non-boolean enabled value disables the server and reports a problem", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, { servers: { typo: { command: ["node", "x.mjs"], enabled: "false" } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers.find((server) => server.name === "typo")?.enabled).toBe(false);
		expect(config.problems.some((problem) => problem.includes("enabled"))).toBe(true);
	});

	test("cwd interpolates like command and refuses unsafe project references", () => {
		const globalDir = tempDir();
		const projectDir = tempDir();
		writeConfig(globalDir, { servers: { g: { command: ["node", "x.mjs"], cwd: "$" + "{HOME}/sub" } } });
		writeProjectConfig(projectDir, {
			servers: {
				ok: { command: ["node", "x.mjs"], cwd: "$" + "{HOME}/work" },
				bad: { command: ["node", "x.mjs"], cwd: "$" + "{FAKE_API_KEY}" },
				refused: { command: ["node", "x.mjs"], cwd: "!never" },
			},
		});
		const config = loadAcpConfig({
			agentDir: globalDir,
			cwd: projectDir,
			env: { HOME: "/test-home", FAKE_API_KEY: "sk-live" },
			projectTrusted: true,
		});
		expect(config.servers.find((server) => server.name === "g")?.cwd).toBe("/test-home/sub");
		expect(config.servers.find((server) => server.name === "ok")?.cwd).toBe("/test-home/work");
		expect(config.servers.some((server) => server.name === "bad")).toBe(false);
		expect(config.servers.some((server) => server.name === "refused")).toBe(false);
		expect(config.problems.some((problem) => problem.includes("cwd"))).toBe(true);
	});

	test("a literal or interpolated cwd named refused remains a valid directory", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, {
			servers: {
				literal: { command: ["node"], cwd: "refused" },
				interpolated: { command: ["node"], cwd: "$" + "{HOME}" },
			},
		});
		const config = loadAcpConfig({
			agentDir: globalDir,
			cwd: tempDir(),
			env: { HOME: "refused" },
			projectTrusted: false,
		});
		expect(config.problems).toEqual([]);
		expect(config.servers.map((server) => [server.name, server.cwd])).toEqual([
			["literal", "refused"],
			["interpolated", "refused"],
		]);
	});

	test.each(["enabled", "timeoutMs", "permission"])("malformed %s diagnostics preserve healthy siblings", (field) => {
		const globalDir = tempDir();
		writeConfig(globalDir, {
			servers: {
				malformed: { command: ["node"], [field]: { toString: "not callable" } },
				healthy: { command: ["node", "healthy.mjs"] },
			},
		});
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers.find((server) => server.name === "healthy")?.command).toEqual(["node", "healthy.mjs"]);
		expect(config.problems).toHaveLength(1);
		expect(config.problems[0]).toContain(`invalid ${field}`);
		const malformed = config.servers.find((server) => server.name === "malformed");
		expect(malformed?.enabled).toBe(field !== "enabled");
		expect(malformed?.timeoutMs).toBeUndefined();
		expect(malformed?.permission).toBe("reject");
	});

	test("inherited safe names cannot enter project interpolation or global child env", () => {
		const projectDir = tempDir();
		const ambient: Record<string, string> = Object.assign(Object.create({ HOME: "/inherited-home" }), {
			PATH: "/bin",
		});
		writeProjectConfig(projectDir, { servers: { inherited: { command: ["node"], cwd: "$" + "{HOME}" } } });
		const config = loadAcpConfig({ agentDir: tempDir(), cwd: projectDir, env: ambient, projectTrusted: true });
		expect(config.servers).toEqual([]);
		expect(config.problems).toHaveLength(1);
		expect(config.problems[0]).toContain("cwd references $" + "{HOME}");
		expect(
			childEnvFor(
				{ name: "global", scope: "global", command: ["node"], enabled: true, permission: "reject" },
				ambient,
			),
		).toEqual({ PATH: "/bin" });
	});

	test("interpolation reads own properties only, so prototype names cannot leak", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, {
			servers: { proto: { command: ["node", "$" + "{toString}"], env: { C: "$" + "{constructor}" } } },
		});
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: { HOME: "/h" }, projectTrusted: false });
		const proto = config.servers.find((server) => server.name === "proto");
		// A prototype member interpolates to the empty string, never the function's source.
		expect(proto?.command).toEqual(["node", ""]);
		expect(proto?.env).toEqual({ C: "" });
	});
});

describe("ACP task runner", () => {
	test.each(["no-init", "config-stall", "close-stall"])(
		"bounds the whole task including %s and reaps the child",
		async (mode) => {
			const pidFile = newPidFile();
			const controller = new AbortController();
			const servers = [
				{
					name: "fake",
					scope: "project" as const,
					command: fixtureCommand(),
					env: { FAKE_ACP_MODE: mode, FAKE_ACP_PID_FILE: pidFile },
					permission: "reject" as const,
					enabled: true,
				},
			];
			const task = runAcpTask(
				{ prompt: "go", timeout_ms: 200, configOptions: [{ configId: "model", value: "m-1" }] },
				{ cwd: tempDir() },
				servers,
				controller.signal,
			);
			try {
				await expect(withinDeadline(task, 800, "whole-task deadline was not enforced")).rejects.toThrow(
					/ACP task timed out after 200ms/,
				);
				const pid = readPid(pidFile);
				expect(pid).toBeGreaterThan(0);
				expect(processAlive(pid)).toBe(false);
			} finally {
				controller.abort();
				await task.catch(() => undefined);
			}
		},
	);

	test("runs a task end to end against the fixture and reaps the child", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const result = await runAcpTask({ prompt: "do the thing" }, { cwd: tempDir() }, servers, undefined);
		expect(result.text).toBe("FAKE-ACP-OK do the thing");
		expect(result.stopReason).toBe("end_turn");
		expect(result.server).toBe("fake");
		expect(result.promptTokens).toBe(11);
		expect(result.completionTokens).toBe(4);
		expect(result.totalTokens).toBe(15);
		expect(result.used).toBe(53);
		expect(result.size).toBe(200);
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test.each([
		{
			label: "per-call timeout",
			timeout_ms: 900_000,
			timeoutMs: 600_000,
			deadline: "ACP task timed out after 900000ms",
		},
		{
			label: "server timeout",
			timeout_ms: undefined,
			timeoutMs: 900_000,
			deadline: "ACP task timed out after 900000ms",
		},
		{
			label: "unconfigured timeout",
			timeout_ms: undefined,
			timeoutMs: undefined,
			deadline: "session/prompt timed out after 600000ms",
		},
	])("uses the $label instead of imposing a shorter prompt deadline", async ({ timeout_ms, timeoutMs, deadline }) => {
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "hang" },
				permission: "reject" as const,
				enabled: true,
				timeoutMs,
			},
		];
		const nativeSetTimeout = globalThis.setTimeout;
		const clock = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation((callback, delay, ...args) =>
				nativeSetTimeout(callback, delay === 600_000 ? 50 : delay === 900_000 ? 500 : delay, ...args),
			);
		try {
			await expect(runAcpTask({ prompt: "go", timeout_ms }, { cwd: tempDir() }, servers, undefined)).rejects.toThrow(
				deadline,
			);
		} finally {
			clock.mockRestore();
		}
	});

	test("an already-aborted signal rejects before spawning an agent", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const controller = new AbortController();
		controller.abort();
		const spawn = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		try {
			await expect(
				runAcpTask({ prompt: "will not run" }, { cwd: tempDir() }, servers, controller.signal),
			).rejects.toThrow("ACP task aborted");
			expect(spawn).not.toHaveBeenCalled();
			expect(existsSync(pidFile)).toBe(false);
		} finally {
			spawn.mockRestore();
			syncBuiltinESMExports();
		}
	});

	test("a broken stdin during a task preserves the error and reaps its child", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "dead-stdin", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const spawn = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		try {
			await expect(
				runAcpTask({ prompt: "broken pipe", timeout_ms: 1_000 }, { cwd: tempDir() }, servers, undefined),
			).rejects.toThrow("ACP stdin write failed");
			expect(processAlive(readPid(pidFile))).toBe(false);
		} finally {
			// Retain the actual ChildProcess handle so red-test cleanup cannot kill a recycled PID.
			for (const result of spawn.mock.results) {
				if (result.type === "return") result.value.kill("SIGKILL");
			}
			spawn.mockRestore();
			syncBuiltinESMExports();
		}
	});

	test("an abort during the handshake rejects the task promptly and still reaps the child", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "no-init", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const controller = new AbortController();
		const agentStarted = armFileAppears(pidFile, 5_000);
		const task = runAcpTask({ prompt: "never finishes" }, { cwd: tempDir() }, servers, controller.signal);
		await agentStarted; // the fixture's pid file exists: the handshake is in flight
		controller.abort();
		await expect(task).rejects.toThrow("ACP task aborted");
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("a missing agent binary fails the task with an AcpError instead of crashing", async () => {
		const servers = [
			{
				name: "gone",
				scope: "project" as const,
				command: ["/nonexistent/acp-test-agent"],
				permission: "reject" as const,
				enabled: true,
			},
		];
		await expect(runAcpTask({ prompt: "nope" }, { cwd: tempDir() }, servers, undefined)).rejects.toBeInstanceOf(
			AcpError,
		);
	});

	test("the spawned child env matches the scope posture", async () => {
		const projectPid = newPidFile();
		const projectServer = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: projectPid, MARKER: "1" },
				permission: "reject" as const,
				enabled: true,
			},
		];
		await runAcpTask({ prompt: "env check" }, { cwd: tempDir() }, projectServer, undefined);
		expect(readPidEnvKeys(projectPid)).toEqual(["FAKE_ACP_MODE", "FAKE_ACP_PID_FILE", "MARKER"]);

		const globalPid = newPidFile();
		const ambientSecret = "ACP_TEST_SECRET_TOKEN";
		process.env[ambientSecret] = "sk-live";
		try {
			const globalServer = [
				{
					name: "fake",
					scope: "global" as const,
					command: fixtureCommand(),
					env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: globalPid },
					permission: "reject" as const,
					enabled: true,
				},
			];
			await runAcpTask({ prompt: "env check" }, { cwd: tempDir() }, globalServer, undefined);
			const keys = readPidEnvKeys(globalPid);
			expect(keys).toContain("PATH");
			expect(keys).toContain("HOME");
			expect(keys).not.toContain(ambientSecret);
		} finally {
			delete process.env[ambientSecret];
		}
	});

	test("setConfigOption sends a string value as-is and a boolean with its type, as the spec requires", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: { ...fixtureEnv("config"), FAKE_ACP_PID_FILE: newPidFile() },
		});
		await client.start();
		const { sessionId } = await client.newSession(tempDir());
		await client.setConfigOption(sessionId, "model", "m-1");
		await client.setConfigOption(sessionId, "brave_mode", true);
		const outcome = await client.prompt(sessionId, "go");
		await client.stop(sessionId);
		expect(outcome.content).toBe("CONFIG model=m-1 type=-\nCONFIG brave_mode=true type=boolean\n");
	});

	test("configOptions are applied to the new session in order before the prompt, and a refused option fails the task", async () => {
		const servers = (mode: string) => [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: mode, FAKE_ACP_PID_FILE: newPidFile() },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const configOptions = [
			{ configId: "model", value: "m-1" },
			{ configId: "max_turns", value: "8" },
		];
		const applied = await runAcpTask(
			{ prompt: "go", configOptions },
			{ cwd: tempDir() },
			servers("config"),
			undefined,
		);
		expect(applied.text).toBe("CONFIG model=m-1 type=-\nCONFIG max_turns=8 type=-\n");
		await expect(
			runAcpTask({ prompt: "go", configOptions }, { cwd: tempDir() }, servers("config-refuse"), undefined),
		).rejects.toThrow("Unknown model: m-1");
	});

	test("resolveServer picks the named server, then the first enabled one", () => {
		const servers = [
			{ name: "a", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: false },
			{ name: "b", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: true },
			{ name: "c", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: true },
		];
		expect(resolveServer(servers, "c")?.name).toBe("c");
		expect(resolveServer(servers, undefined)?.name).toBe("b");
		expect(() => resolveServer(servers, "a")).toThrow(/No enabled ACP server named "a"/);
		expect(() => resolveServer([], undefined)).toThrow(/No enabled ACP server is configured/);
	});
});

describe("ACP registered tool", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	test("timeout_ms is bounded to values setTimeout can honor", () => {
		const tool = { name: "acp", description: "ACP task", parameters: ACP_PARAMETERS };
		for (const timeout_ms of [0, -1, 2_147_483_648]) {
			expect(() => validateToolArguments(tool, fauxToolCall("acp", { prompt: "x", timeout_ms }))).toThrow();
		}
		for (const timeout_ms of [1, 2_147_483_647]) {
			expect(validateToolArguments(tool, fauxToolCall("acp", { prompt: "x", timeout_ms }))).toEqual({
				prompt: "x",
				timeout_ms,
			});
		}
	});

	test("delegates through the session agent dir and returns usage in details", async () => {
		const harness = await createHarness({ initialActiveToolNames: [], extensionFactories: [acpExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		mkdirSync(join(harness.tempDir, "agent"), { recursive: true });
		writeFileSync(
			join(harness.tempDir, "agent", "acp.json"),
			JSON.stringify({
				servers: {
					fake: { command: fixtureCommand(), env: { FAKE_ACP_MODE: "happy" }, permission: "auto-approve" },
				},
			}),
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("acp", { prompt: "harness-delegate" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = getToolResult(harness, "acp");
		expect(getMessageText(result)).toBe("FAKE-ACP-OK harness-delegate");
		expect(result.details).toEqual({
			server: "fake",
			stopReason: "end_turn",
			promptTokens: 11,
			completionTokens: 4,
			totalTokens: 15,
			used: 53,
			size: 200,
		});
	});

	test("the tool streams the agent's activity as partial results before it settles", async () => {
		const { partials, activities, ended, result } = await toolTurnWithPartials(harnesses, "stream", "live-view");
		// Five partials: the thought, the tool call's start and completion, then the reply's two chunks.
		// The tool's in-progress status adds none.
		expect(activities).toEqual(["thinking", "Read notes.md", "Read notes.md", "replying", "replying"]);
		const final = partials.at(-1) ?? "";
		const positions = ["THINK-1 ", "Read notes.md", "completed", "FAKE-ACP-OK live-view"].map((piece) =>
			final.indexOf(piece),
		);
		// The view shows what the agent did, in the order it did it, and grows as it goes.
		expect(positions.every((at) => at >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		expect(partials.every((text, index) => index === 0 || text.startsWith(partials[index - 1] ?? ""))).toBe(true);
		// The settled result is the reply alone: the live view never leaks into it.
		expect(getMessageText(result)).toBe("FAKE-ACP-OK live-view");
		expect(result.details).not.toHaveProperty("progress");
		expect(ended).toBe(true);
	});

	test("the live view is a bounded tail: no partial exceeds 2,000 characters", async () => {
		const { partials, result } = await toolTurnWithPartials(harnesses, "long-stream", "long");
		// Five 700-character chunks: the view rolls its tail instead of growing with the reply.
		expect(partials).toHaveLength(5);
		for (const text of partials) expect(text.length).toBeLessThanOrEqual(2_000);
		expect(partials.at(-1)).toBe("c".repeat(600) + "d".repeat(700) + "e".repeat(700));
		// The settled result is the whole reply, independent of the view's bound.
		expect(getMessageText(result)).toHaveLength(3_500);
	});

	test("a settled tool call's title is forgotten, so a long turn keeps no title per call", async () => {
		const { partials } = await toolTurnWithPartials(harnesses, "many-tools", "many");
		const final = partials.at(-1) ?? "";
		// Thirty settled calls, each shown under its title...
		for (let call = 1; call <= 30; call++) expect(final).toContain(`Read ${call}.md`);
		// ...then the first one fails again with no title repeated: the view no longer has it.
		const lastLine = final.trimEnd().split("\n").at(-1) ?? "";
		expect(lastLine).toContain("tool-1");
		expect(lastLine).not.toContain("Read 1.md");
	});

	test("a server-resolution failure carries the config problems that caused it", async () => {
		const harness = await createHarness({ initialActiveToolNames: [], extensionFactories: [acpExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		mkdirSync(join(harness.tempDir, "agent"), { recursive: true });
		writeFileSync(
			join(harness.tempDir, "agent", "acp.json"),
			JSON.stringify({
				servers: {
					ok: { command: fixtureCommand(), env: { FAKE_ACP_MODE: "happy" } },
					bad: { command: ["!never"] },
				},
			}),
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("acp", { prompt: "x", server: "bad" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const text = getMessageText(getToolResult(harness, "acp"));
		expect(text).toContain('No enabled ACP server named "bad"');
		expect(text).toContain("Config problems:");
		expect(text).toContain('server "bad" command contains a forbidden "!" value');
	});
});
