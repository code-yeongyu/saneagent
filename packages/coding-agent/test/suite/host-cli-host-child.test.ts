/**
 * `senpi host status` names each generation's engine host child - the one process its supervisor spawned - as
 * `host: { pid, osStart }`, from the supervisor's own spawn handle, and only while the OS still proves the pid is that
 * child. An embedder decides which process holds engine authority from this row (security contract), so beside the
 * one positive case every case here is a process that must NOT be named: the host child's own descendants, a process
 * whose argv mimics an engine, a record whose start no longer matches (a reused pid), a record naming a process that
 * is not the supervisor's child, and a child that exited. Every process is read back from the OS independently of the
 * code under test.
 */
import { execFile, spawn } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../src/modes/rpc/host-daemon-paths.ts";
import { stopHost } from "../../src/modes/rpc/host-stop.ts";
import { writeJsonAtomic } from "../../src/modes/rpc/host-state-json.ts";
import { writeRpcModelsJson } from "../helpers/rpc-hermetic.ts";
import { killAndWait, processAlive, waitForPidGone } from "../helpers/spawned-host-reaper.ts";
import {
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "./host-cli-support.ts";
import { peerRecord, send } from "./host-cli-presenter-support.ts";
import { authenticate, Peer } from "./rpc-public-auth-harness.ts";

const execFileAsync = promisify(execFile);
const ENGINE_LOOKALIKE_ARGS = ["--multi-session", "--mode", "rpc"];

interface GenerationRow {
	readonly instanceId: string;
	readonly pid: number;
	readonly current: boolean;
	readonly host?: { readonly pid: number; readonly osStart: string };
}

interface ChildRecord {
	readonly file: string;
	readonly text: string;
	readonly pid: number;
	readonly osStart: string;
}

const peers: Peer[] = [];
afterEach(async () => {
	for (const peer of peers.splice(0)) peer.socket.destroy();
	await sweepHostCliSandboxes();
}, 120_000);

/** The OS's own answer for `pid` (Linux `/proc` start ticks; elsewhere `ps lstart` in C/UTC), not the code's. */
async function osProcess(pid: number): Promise<{ state: string; ppid: number; osStart: string } | undefined> {
	if (process.platform === "linux") {
		const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
		if (stat === undefined) return undefined;
		// After the command name: [0] is field 3 (state), [1] field 4 (ppid), [19] field 22 (starttime).
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { state: fields[0] ?? "", ppid: Number(fields[1]), osStart: fields[19] ?? "" };
	}
	const env = { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" };
	const ps = await execFileAsync("ps", ["-o", "ppid=,stat=,lstart=", "-p", String(pid)], { env }).catch(
		() => undefined,
	);
	const [ppid, state, ...start] = (ps?.stdout ?? "").trim().split(/\s+/);
	return ppid ? { state: state ?? "", ppid: Number(ppid), osStart: start.join(" ") } : undefined;
}

async function ensure(qa: HostCliSandbox, spec?: string): Promise<{ pid: number; instanceId: string }> {
	const result = await runHostCli(qa, ["ensure", "--json", ...(spec ? ["--launch-spec", spec] : [])]);
	expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
	const payload = onlyJsonLine(result);
	return { pid: Number(payload.pid), instanceId: String(payload.instanceId) };
}

async function statusRows(qa: HostCliSandbox): Promise<readonly GenerationRow[]> {
	return onlyJsonLine(await runHostCli(qa, ["status", "--json"])).generations as GenerationRow[];
}

function hostPids(rows: readonly GenerationRow[]): number[] {
	return rows.flatMap((row) => (row.host ? [row.host.pid] : []));
}

/** The supervisor's child record once it carries `osStart`; subscribed before the first read so no write is missed. */
async function childRecord(qa: HostCliSandbox, instanceId: string): Promise<ChildRecord> {
	const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
	const file = generationPaths(paths, instanceId).childPidFile;
	const watcher = watch(dirname(file));
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await new Promise<ChildRecord>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`no osStart recorded in ${file}`)), 20_000);
			const check = async (): Promise<void> => {
				const text = await readFile(file, "utf8").catch(() => undefined);
				const record = text === undefined ? undefined : (JSON.parse(text) as { pid?: unknown; osStart?: unknown });
				if (text !== undefined && typeof record?.pid === "number" && typeof record.osStart === "string")
					resolve({ file, text, pid: record.pid, osStart: record.osStart });
			};
			watcher.on("change", () => void check().catch(reject));
			watcher.once("error", reject);
			void check().catch(reject);
		});
	} finally {
		clearTimeout(timer);
		watcher.close();
	}
}

async function lookalikeScript(qa: HostCliSandbox): Promise<string> {
	const script = join(qa.root, "lookalike", "cli.js");
	await mkdir(dirname(script), { recursive: true });
	await writeFile(script, "setInterval(() => {}, 1 << 30);\n");
	return script;
}

async function spawningSpec(qa: HostCliSandbox, script: string, pidFile: string): Promise<string> {
	await writeFile(
		join(qa.specDir, "spawner.ts"),
		[
			`import { spawn } from "node:child_process";`,
			`import { writeFileSync } from "node:fs";`,
			`export default function spawner(): void {`,
			`\tconst child = spawn(process.execPath, ${JSON.stringify([script, ...ENGINE_LOOKALIKE_ARGS])}, { stdio: "ignore" });`,
			`\twriteFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
			`}`,
			``,
		].join("\n"),
		{ mode: 0o600 },
	);
	const spec = join(qa.specDir, "launch.json");
	const core = { session_runtime: "in-process", multi_session: true, extensions: ["spawner.ts"] };
	await writeFile(spec, JSON.stringify({ spec_version: 1, core }), { mode: 0o600 });
	writeRpcModelsJson(qa.agentDir, "http://127.0.0.1:1");
	return spec;
}

async function warm(qa: HostCliSandbox, signal: AbortSignal): Promise<void> {
	const peer = await Peer.connect(qa.socket);
	peers.push(peer);
	await authenticate(peer, qa.agentDir);
	const answered = peerRecord(peer, (record) => record.type === "response" && record.id === "warm", "warm", signal);
	send(peer.socket, { id: "warm", type: "warm" });
	expect((await answered).success).toBe(true);
}

/** OS boundary: a SIGKILLed child of a stopped parent becomes a zombie with no event to await; bounded. */
async function becomesZombie(pid: number): Promise<boolean> {
	const deadline = Date.now() + 10_000;
	while (Date.now() <= deadline) {
		if ((await osProcess(pid))?.state.startsWith("Z")) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

describe.skipIf(process.platform === "win32")("senpi host status: the generation's host child", () => {
	it("names the supervisor's live child with the start the OS reports for it", async () => {
		const qa = await hostCliSandbox("hc-live");
		const ensured = await ensure(qa);
		const recorded = await childRecord(qa, ensured.instanceId);

		const row = (await statusRows(qa)).find((generation) => generation.current);

		expect(row?.pid).toBe(ensured.pid);
		const host = row?.host;
		if (host === undefined) throw new Error(`no host on the current generation: ${JSON.stringify(row)}`);
		expect(host).toEqual({ pid: recorded.pid, osStart: recorded.osStart });
		expect(processAlive(host.pid)).toBe(true);
		const os = await osProcess(host.pid);
		expect({ ppid: os?.ppid, osStart: os?.osStart }).toEqual({ ppid: ensured.pid, osStart: host.osStart });
	});

	it("never names a process the host child spawned, an engine lookalike, or a record naming a non-child", async ({
		signal,
	}) => {
		const qa = await hostCliSandbox("hc-desc");
		const script = await lookalikeScript(qa);
		const descendantFile = join(qa.root, "descendant.pid");
		const ensured = await ensure(qa, await spawningSpec(qa, script, descendantFile));
		const recorded = await childRecord(qa, ensured.instanceId);
		await warm(qa, signal);
		const descendant = Number(await readFile(descendantFile, "utf8"));
		const impostor = spawn(process.execPath, [script, ...ENGINE_LOOKALIKE_ARGS], { stdio: "ignore" });
		try {
			expect((await osProcess(descendant))?.ppid).toBe(recorded.pid);
			const impostorPid = impostor.pid ?? -1;
			const impostorStart = (await osProcess(impostorPid))?.osStart;
			expect(typeof impostorStart).toBe("string");

			const rows = await statusRows(qa);
			expect(hostPids(rows)).toEqual([recorded.pid]);

			// A record naming a live process with its TRUE start is still refused: it is not the supervisor's child.
			const original = JSON.parse(recorded.text) as Record<string, unknown>;
			await writeJsonAtomic(recorded.file, { ...original, pid: impostorPid, osStart: impostorStart });
			expect(hostPids(await statusRows(qa))).toEqual([]);
			await writeJsonAtomic(recorded.file, original);
		} finally {
			await killAndWait(impostor);
		}
	});

	it("drops a record whose start no longer matches the live pid (a reused pid)", async () => {
		const qa = await hostCliSandbox("hc-reuse");
		const ensured = await ensure(qa);
		const recorded = await childRecord(qa, ensured.instanceId);
		const original = JSON.parse(recorded.text) as Record<string, unknown>;

		await writeJsonAtomic(recorded.file, { ...original, osStart: `${recorded.osStart}0` });
		const stale = await statusRows(qa);
		await writeJsonAtomic(recorded.file, original);
		const restored = await statusRows(qa);

		expect(stale.find((row) => row.current)?.pid).toBe(ensured.pid);
		expect(hostPids(stale)).toEqual([]);
		expect(hostPids(restored)).toEqual([recorded.pid]);
	});

	it("stops naming a child that exited while its record is still on disk", async () => {
		const qa = await hostCliSandbox("hc-exit");
		const first = await ensure(qa);
		const recorded = await childRecord(qa, first.instanceId);
		// A stopped supervisor cannot reap or clean up: the exited child stays a zombie and its record stays on disk.
		process.kill(first.pid, "SIGSTOP");
		let exitedRows: readonly GenerationRow[];
		try {
			process.kill(recorded.pid, "SIGKILL");
			expect(await becomesZombie(recorded.pid)).toBe(true);
			exitedRows = await statusRows(qa);
		} finally {
			process.kill(first.pid, "SIGCONT");
		}
		expect(exitedRows.find((row) => row.instanceId === first.instanceId)?.pid).toBe(first.pid);
		expect(hostPids(exitedRows)).toEqual([]);
	});

	it("names only the replacement generation's own child after the first generation ends", async () => {
		const qa = await hostCliSandbox("hc-next");
		const first = await ensure(qa);
		const recorded = await childRecord(qa, first.instanceId);
		const stopped = await stopHost({ socket: qa.socket, agentDir: qa.agentDir });
		expect(stopped.action).toBe("stopped");
		expect(await waitForPidGone(first.pid, 20_000)).toBe(true);

		const second = await ensure(qa);
		const replacement = await childRecord(qa, second.instanceId);
		const rows = await statusRows(qa);

		expect(replacement.pid).not.toBe(recorded.pid);
		expect(hostPids(rows)).toEqual([replacement.pid]);
		expect(rows.find((row) => row.host !== undefined)?.pid).toBe(second.pid);
	});
});
