// senpi#4239 per-session cost of a shared host (benchmark, not a test gate; Linux only, it reads /proc). One run is
// one fresh multi-session RPC host. It opens `--n` NEW sessions (no transcript to reload), optionally drives `--turns`
// scripted turns in each so the session is a worked one, waits `--settle-ms`, and prints one JSON line: the host's
// anonymous RSS, threads and descriptors, every process below it, and the live heap read from a memory_report heap
// snapshot (taken after a full collection). Run it at several `--n` and divide the difference by the session count:
// most of a session's cost sits in worker threads and helper processes, which the heap figure does not include.
//
//   bun packages/coding-agent/test/benchmarks/4239-host-idle-sessions.ts --n 20 --turns 1
//   bun .../4239-host-idle-sessions.ts --n 20 --turns 1 --tool eval --tool-args '{"language":"js","code":"1","summary":"x"}'
//   bun .../4239-host-idle-sessions.ts --cli /path/to/compiled-engine --host-arg --extension --host-arg /path/to/plugin --n 20
//
// `--cli` is this checkout's src/cli.ts by default; a compiled engine binary works too, with `--host-arg` passing its
// launch arguments through. `--lean` adds the --no-skills/--no-context-files flags. `--inventory <file>` also writes
// the thread, descriptor and descendant tallies, to diff between two session counts. `--codemode <json>` is the
// fixture user's codemode.json (for example '{"memory":{"idleParkMinutes":0.05}}', so an idle eval kernel retires
// within the settle time) and `--env KEY=VALUE` adds to the host's environment.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inventory, readHost } from "./4239-host-process-probe.ts";

if (process.platform !== "linux") throw new Error("this benchmark reads /proc: run it on Linux");
const argv = process.argv.slice(2);
const values = (name: string) => argv.flatMap((arg, index) => (arg === `--${name}` ? [argv[index + 1] ?? ""] : []));
const cli = resolve(values("cli")[0] ?? join(import.meta.dirname, "../../src/cli.ts"));
const sessions = Number(values("n")[0] ?? "5");
const turns = Number(values("turns")[0] ?? "0");
const settleMs = Number(values("settle-ms")[0] ?? "5000");
const provider = resolve(import.meta.dirname, "3110-scripted-provider.ts");

const root = realpathSync(mkdtempSync(join(tmpdir(), "s4239-bench-")));
const home = join(root, "home");
const agentDir = join(root, "agent");
const cwd = join(root, "project");
// The host refuses a key root writable by group or others, so the fixture owns its mode (senpi#4541).
for (const dir of [home, agentDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "README.md"), "bench\n");
writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [cwd]: true })}\n`);

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env))
	if (value !== undefined && !/^(OMO_|SENPI_|PI_|DBUS_|XDG_)/.test(key)) env[key] = value;
Object.assign(env, {
	HOME: home,
	TMPDIR: root,
	XDG_RUNTIME_DIR: join(root, "xdg"),
	SENPI_CODING_AGENT_DIR: agentDir,
	SENPI_RPC_HOST_REAPER: "0",
	SENPI_TELEMETRY_DISABLED: "1",
	SENPI_MEMORY_REPORT: "1",
	SENPI_MEMORY_REPORT_SNAPSHOT: "1",
	BENCH_TOOLS_PER_RUN: "1",
	BENCH_LATENCY_MS: "20",
	...(values("tool")[0] === undefined ? {} : { BENCH_TOOL_NAME: values("tool")[0] }),
	...(values("tool-args")[0] === undefined ? {} : { BENCH_TOOL_ARGS: values("tool-args")[0] }),
});
for (const pair of values("env")) {
	const at = pair.indexOf("=");
	if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
}
mkdirSync(join(root, "xdg"), { mode: 0o700 });
const codemodeSettings = values("codemode")[0];
if (codemodeSettings !== undefined) {
	mkdirSync(join(home, ".senpi", "agent"), { recursive: true, mode: 0o700 });
	writeFileSync(join(home, ".senpi", "agent", "codemode.json"), `${codemodeSettings}\n`);
}
const socket = join(root, "h.sock");
const hostArgs = [
	"--mode",
	"rpc",
	"--multi-session",
	"--listen",
	`unix://${socket}`,
	"--session-runtime",
	"in-process",
	...["-e", provider, "--provider", "bench3110", "--model", "m1"],
	...(argv.includes("--lean") ? ["--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes"] : []),
	...values("host-arg"),
];
const fromSource = cli.endsWith(".ts") || cli.endsWith(".js");
const host = spawn(fromSource ? process.execPath : cli, fromSource ? [cli, ...hostArgs] : hostArgs, {
	cwd,
	env,
	stdio: ["ignore", "ignore", "pipe"],
});
const hostPid = host.pid ?? 0;
let stderrTail = "";
host.stderr?.on("data", (chunk: Buffer) => {
	stderrTail = (stderrTail + chunk.toString()).slice(-4000);
});
let exitCode: number | null | undefined;
const hostExited = new Promise<void>((exited) =>
	host.once("exit", (code) => {
		exitCode = code;
		exited();
	}),
);
const stop = async (): Promise<void> => {
	host.kill("SIGTERM");
	const forced = setTimeout(() => host.kill("SIGKILL"), 15_000);
	await hostExited;
	clearTimeout(forced);
	rmSync(root, { recursive: true, force: true });
};
const fail = async (message: string): Promise<never> => {
	await stop();
	throw new Error(`${message}\n--- host stderr ---\n${stderrTail}`);
};

for (let attempt = 0; attempt < 900 && !existsSync(socket) && exitCode === undefined; attempt++) await sleep(100);
if (!existsSync(socket))
	await fail(exitCode === undefined ? "the host did not listen within 90 s" : `the host exited ${exitCode}`);

const connection = createConnection(socket);
await new Promise((ready) => connection.once("connect", ready));
type Reply = { readonly success?: boolean; readonly data?: Record<string, unknown>; readonly error?: string };
const waiting = new Map<string, (reply: Reply) => void>();
let buffered = "";
connection.on("data", (chunk) => {
	buffered += chunk.toString();
	for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
		const line = buffered.slice(0, newline);
		buffered = buffered.slice(newline + 1);
		if (!line.includes('"response"')) continue;
		const reply = JSON.parse(line);
		waiting.get(reply.id)?.(reply);
		waiting.delete(reply.id);
	}
});
let sequence = 0;
const call = (command: Record<string, unknown>) =>
	new Promise<Reply>((settle) => {
		const id = `b${++sequence}`;
		waiting.set(id, settle);
		connection.write(`${JSON.stringify({ id, ...command })}\n`);
	});

const empty = readHost(hostPid);
const ids: string[] = [];
// Opened one at a time: the reading is the resident cost, not what concurrent opens peak at.
for (let index = 0; index < sessions; index++) {
	const opened = await call({ type: "open_session", cwd, retain_on_disconnect: true });
	const id = opened.data?.sessionId;
	if (opened.success !== true || typeof id !== "string") await fail(`open_session failed: ${JSON.stringify(opened)}`);
	ids.push(String(id));
}
await Promise.all(
	ids.map(async (sessionId) => {
		for (let turn = 0; turn < turns; turn++) {
			const prompted = await call({ type: "prompt", sessionId, message: `run ${turn}` });
			if (prompted.success === false) await fail(`prompt failed: ${JSON.stringify(prompted)}`);
			for (;;) {
				const state = await call({ type: "get_state", sessionId });
				if (state.data?.isStreaming === false && state.data?.isCompacting === false) break;
				await sleep(100);
			}
		}
	}),
);
await sleep(settleMs);
const idle = readHost(hostPid);
const inventoryPath = values("inventory")[0];
if (inventoryPath !== undefined)
	writeFileSync(resolve(inventoryPath), `${JSON.stringify(inventory(hostPid, root), null, 1)}\n`);

const report = await call({ type: "memory_report", sessionId: ids[0] });
const snapshotPath = report.data?.heapSnapshot;
let liveHeapMb: number | null = null;
if (typeof snapshotPath === "string") {
	const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
	const fields: string[] = snapshot.snapshot.meta.node_fields;
	let bytes = 0;
	for (let index = fields.indexOf("self_size"); index < snapshot.nodes.length; index += fields.length)
		bytes += snapshot.nodes[index];
	liveHeapMb = Math.round((bytes / 1048576) * 10) / 10;
}

console.log(JSON.stringify({ cli, sessions, turns, settleMs, empty, idle, liveHeapMb }));
connection.destroy();
await stop();
