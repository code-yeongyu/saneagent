// senpi#8168 restore soak (benchmark, not a test gate; Linux only, it reads /proc). One run is one fresh multi-session
// RPC host that opens `--n` long, many-times-compacted transcripts (8168-restore-fixtures.ts) as retained sessions,
// drops its client so every session sits idle like a handoff's restored set, then samples the host every `--sample-s`
// seconds for `--minutes`: RSS, anonymous RSS, CPU percent of one core over the interval, and the busiest threads.
// `--snapshot` ends with a memory_report heap snapshot and prints the heaviest node classes by retained self size.
//
//   bun packages/coding-agent/test/benchmarks/8168-restore-soak.ts --n 200 --minutes 10
//   bun .../8168-restore-soak.ts --n 0 --minutes 10        (the same host with nothing restored)
//   bun .../8168-restore-soak.ts --n 200 --host-arg --extension --host-arg <omo plugin> --runtime-arg --cpu-prof
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fixtureSessionDir, writeFixtureSessions } from "./8168-restore-fixtures.ts";
import { readHost } from "./4239-host-process-probe.ts";

if (process.platform !== "linux") throw new Error("this benchmark reads /proc: run it on Linux");
const argv = process.argv.slice(2);
const values = (name: string) => argv.flatMap((arg, index) => (arg === `--${name}` ? [argv[index + 1] ?? ""] : []));
const value = (name: string, fallback: string) => values(name)[0] ?? fallback;
const sessions = Number(value("n", "50"));
const minutes = Number(value("minutes", "10"));
const sampleMs = Number(value("sample-s", "60")) * 1000;
const cli = resolve(value("cli", join(import.meta.dirname, "../../src/cli.ts")));
const provider = resolve(import.meta.dirname, "3110-scripted-provider.ts");
const shape = {
	sessions,
	rounds: Number(value("rounds", "12")),
	turnsPerRound: Number(value("turns", "6")),
	deliveriesPerTurn: Number(value("deliveries", "6")),
	customPerTurn: Number(value("customs", "4")),
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "s8168-soak-")));
const home = join(root, "home");
const agentDir = join(root, "agent");
const cwd = join(root, "project");
for (const dir of [home, agentDir, join(root, "xdg")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "README.md"), "bench\n");
writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [cwd]: true })}\n`);
const taskDir = join(cwd, ".omo", "senpi-task", "tasks");
mkdirSync(taskDir, { recursive: true });
for (let index = 0; index < Number(value("task-records", "0")); index++) {
	const record = {
		id: `st_${index}`,
		status: "completed",
		root_session_id: `root-${index}`,
		output: "x".repeat(12_000),
	};
	writeFileSync(join(taskDir, `st_${index}.json`), JSON.stringify(record));
}
const fixtureStart = performance.now();
const paths = writeFixtureSessions(cwd, fixtureSessionDir(agentDir), shape);
const fixtureBytes = paths.reduce((sum, path) => sum + readFileSync(path).byteLength, 0);
console.log(
	JSON.stringify({
		phase: "fixtures",
		shape,
		fixtureMb: Math.round(fixtureBytes / 1048576),
		ms: Math.round(performance.now() - fixtureStart),
	}),
);

const env: Record<string, string> = {};
for (const [key, entry] of Object.entries(process.env))
	if (entry !== undefined && !/^(OMO_|SENPI_|PI_|DBUS_|XDG_)/.test(key)) env[key] = entry;
Object.assign(env, {
	HOME: home,
	TMPDIR: root,
	XDG_RUNTIME_DIR: join(root, "xdg"),
	SENPI_CODING_AGENT_DIR: agentDir,
	SENPI_RPC_HOST_REAPER: "0",
	SENPI_TELEMETRY_DISABLED: "1",
	SENPI_MEMORY_REPORT: "1",
	SENPI_MEMORY_REPORT_SNAPSHOT: argv.includes("--snapshot") ? "1" : "0",
});
const socketPath = join(root, "h.sock");
const hostArgs = [
	"--mode",
	"rpc",
	"--multi-session",
	"--listen",
	`unix://${socketPath}`,
	"--session-runtime",
	"in-process",
];
hostArgs.push("-e", provider, "--provider", "bench3110", "--model", "m1", "--no-skills", "--no-context-files");
hostArgs.push(...values("host-arg"));
const host = spawn(process.execPath, [...values("runtime-arg"), cli, ...hostArgs], {
	cwd,
	env,
	stdio: ["ignore", "ignore", "pipe"],
});
const hostPid = host.pid ?? 0;
let stderrTail = "";
host.stderr?.on("data", (chunk: Buffer) => {
	stderrTail = (stderrTail + chunk.toString()).slice(-4000);
});
const hostExited = new Promise<void>((exited) => host.once("exit", () => exited()));
const stop = async (): Promise<void> => {
	host.kill("SIGTERM");
	const forced = setTimeout(() => host.kill("SIGKILL"), 15_000);
	await hostExited;
	clearTimeout(forced);
	rmSync(root, { recursive: true, force: true });
};
process.once("SIGINT", () => void stop().then(() => process.exit(130)));

type Reply = { readonly success?: boolean; readonly data?: Record<string, unknown>; readonly error?: string };
async function connect(): Promise<{ socket: Socket; call: (command: Record<string, unknown>) => Promise<Reply> }> {
	const socket = createConnection(socketPath);
	await new Promise((ready) => socket.once("connect", ready));
	const waiting = new Map<string, (reply: Reply) => void>();
	let buffered = "";
	let sequence = 0;
	socket.on("data", (chunk) => {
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
	const call = (command: Record<string, unknown>) =>
		new Promise<Reply>((settle) => {
			const id = `c${++sequence}`;
			waiting.set(id, settle);
			socket.write(`${JSON.stringify({ id, ...command })}\n`);
		});
	return { socket, call };
}

const ticks = (stat: string): number => {
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return Number(fields[11]) + Number(fields[12]);
};
const threadTicks = (): Map<string, number> => {
	const byThread = new Map<string, number>();
	for (const tid of readdirSync(`/proc/${hostPid}/task`)) {
		try {
			const stat = readFileSync(`/proc/${hostPid}/task/${tid}/stat`, "utf8");
			const name = `${stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"))}#${tid}`;
			byThread.set(name, ticks(stat));
		} catch {}
	}
	return byThread;
};
const clockTicks = 100;

for (let attempt = 0; attempt < 900 && !existsSync(socketPath); attempt++) await sleep(100);
if (!existsSync(socketPath)) {
	await stop();
	throw new Error(`the host did not listen\n${stderrTail}`);
}
const empty = readHost(hostPid);
const opener = await connect();
const openStart = performance.now();
const ids: string[] = [];
for (const sessionPath of paths) {
	const opened = await opener.call({ type: "open_session", cwd, sessionPath, retain_on_disconnect: true });
	if (opened.success !== true) {
		await stop();
		throw new Error(`open_session failed: ${JSON.stringify(opened)}\n${stderrTail}`);
	}
	ids.push(String(opened.data?.sessionId));
}
opener.socket.destroy();
console.log(
	JSON.stringify({
		phase: "opened",
		sessions: ids.length,
		ms: Math.round(performance.now() - openStart),
		empty,
		host: readHost(hostPid),
	}),
);

let previousTicks = ticks(readFileSync(`/proc/${hostPid}/stat`, "utf8"));
let previousThreads = threadTicks();
let previousAt = performance.now();
const deadline = previousAt + minutes * 60_000;
while (performance.now() < deadline) {
	await sleep(sampleMs);
	const now = performance.now();
	const seconds = (now - previousAt) / 1000;
	const total = ticks(readFileSync(`/proc/${hostPid}/stat`, "utf8"));
	const threads = threadTicks();
	const busiest = [...threads]
		.map(
			([name, count]) =>
				[name, Math.round(((count - (previousThreads.get(name) ?? 0)) / clockTicks / seconds) * 100)] as const,
		)
		.filter(([, percent]) => percent > 0)
		.sort((left, right) => right[1] - left[1])
		.slice(0, 5);
	const cpuPercent = Math.round(((total - previousTicks) / clockTicks / seconds) * 100);
	const minute = Math.round(((now - openStart) / 60_000) * 10) / 10;
	console.log(JSON.stringify({ phase: "sample", minute, cpuPercent, busiest, host: readHost(hostPid) }));
	[previousTicks, previousThreads, previousAt] = [total, threads, now];
}

if (ids[0] !== undefined) {
	const reporter = await connect();
	const beforeCollection = readHost(hostPid);
	const report = await reporter.call({ type: "memory_report", sessionId: ids[0] });
	reporter.socket.destroy();
	await sleep(5000);
	const afterCollection = readHost(hostPid);
	const { heapSnapshot: _path, ...summary } = report.data ?? {};
	const line = {
		phase: "memory_report",
		success: report.success,
		error: report.error,
		beforeCollection,
		afterCollection,
		summary,
	};
	console.log(JSON.stringify(line).slice(0, 6000));
	const snapshotPath = report.data?.heapSnapshot;
	if (typeof snapshotPath === "string") {
		const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
		const fields: string[] = snapshot.snapshot.meta.node_fields;
		const [nameAt, sizeAt] = [fields.indexOf("name"), fields.indexOf("self_size")];
		const byClass = new Map<string, { count: number; bytes: number }>();
		for (let base = 0; base < snapshot.nodes.length; base += fields.length) {
			const name = String(snapshot.strings[snapshot.nodes[base + nameAt]]).slice(0, 60);
			const row = byClass.get(name) ?? { count: 0, bytes: 0 };
			row.count++;
			row.bytes += snapshot.nodes[base + sizeAt];
			byClass.set(name, row);
		}
		const top = [...byClass].sort((left, right) => right[1].bytes - left[1].bytes).slice(0, 25);
		console.log(
			JSON.stringify({
				phase: "snapshot",
				classes: top.map(([name, row]) => ({ name, count: row.count, mb: Math.round(row.bytes / 104857.6) / 10 })),
			}),
		);
	} else console.log(JSON.stringify({ phase: "snapshot", error: report.error ?? "no snapshot" }));
}
await stop();
