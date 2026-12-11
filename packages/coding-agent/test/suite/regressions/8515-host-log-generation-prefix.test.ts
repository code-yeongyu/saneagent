import { watch } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import {
	GENERATION_HOST_ARGS,
	generationEnv,
	generationScratch,
	JsonlPeer,
	openedSessionId,
	reapProcessesUnder,
	supervisorLaunch,
} from "../../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";

const PREFIXED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) gen=([0-9a-f]{8}) pid=(\d+) (.*)$/;

interface LogLine {
	readonly gen: string;
	readonly pid: number;
	readonly text: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 120_000);

function parseLog(text: string): { lines: LogLine[]; unprefixed: string[] } {
	const lines: LogLine[] = [];
	const unprefixed: string[] = [];
	for (const raw of text.split("\n")) {
		if (raw === "") continue;
		const match = PREFIXED.exec(raw);
		if (match === null) unprefixed.push(raw);
		else lines.push({ gen: match[2] ?? "", pid: Number(match[3]), text: match[4] ?? "" });
	}
	return { lines, unprefixed };
}

/** Resolves once `ready(log)` holds, re-reading the log on every change to it; rejects after `timeoutMs`. */
async function logState(path: string, ready: (text: string) => boolean, timeoutMs: number): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const check = async () => {
			const text = await readFile(path, "utf8");
			if (ready(text)) finish(() => resolve(text));
		};
		const watcher = watch(path, () => void check().catch((cause: unknown) => finish(() => reject(cause))));
		const timer = setTimeout(
			() => finish(() => reject(new Error(`stderr.log never reached the expected state:\n${path}`))),
			timeoutMs,
		);
		function finish(settle: () => void) {
			watcher.close();
			clearTimeout(timer);
			settle();
		}
		void check().catch((cause: unknown) => finish(() => reject(cause)));
	});
}

describe.skipIf(process.platform === "win32")("senpi#8515: the shared host stderr.log names its writer", () => {
	it("prefixes every supervisor and host-child line of two overlapping generations with time, generation and pid", async () => {
		const qa = generationScratch("log-prefix");
		const peers: JsonlPeer[] = [];
		cleanups.push(async () => {
			for (const peer of peers) peer.destroy();
			await reapProcessesUnder(qa.root);
			await rm(qa.root, { recursive: true, force: true });
		});
		writeRpcModelsJson(qa.agentDir, "http://127.0.0.1:1");
		// One write ends mid-line and the next carries two lines: the prefix goes on each line, once.
		const extension = join(qa.root, "stderr-probe.ts");
		await writeFile(
			extension,
			`export default function (pi) {
				pi.on("session_start", () => {
					process.stderr.write("8515 probe first ");
					process.stderr.write("line\\n8515 probe second line\\n");
				});
			}`,
		);
		const launch = {
			socket: qa.socket,
			agentDir: qa.agentDir,
			hostArgs: [...GENERATION_HOST_ARGS, "--session-runtime", "in-process", "--extension", extension],
			env: generationEnv(qa),
			_test: { readinessTimeoutMs: 20_000, launch: supervisorLaunch },
		};
		const openSession = async (name: string) => {
			const peer = await JsonlPeer.connect(qa.socket);
			peers.push(peer);
			const sessionPath = join(qa.sessionDir, `${name}.jsonl`);
			openedSessionId(await peer.request({ id: name, type: "open_session", cwd: qa.cwd, sessionPath }));
		};

		await ensureHost({ ...launch, policy: { idleExitMs: 600_000 } });
		const predecessor = (await probeSandboxHost(qa))?.instanceId;
		expect(predecessor).toBeTypeOf("string");
		await openSession("predecessor");
		const successor = await handoffHost(launch);
		if (successor.action !== "handoff") throw new Error(`handoff refused: ${JSON.stringify(successor)}`);
		await openSession("successor");

		const gens = [String(predecessor).slice(0, 8), successor.instanceId.slice(0, 8)];
		const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
		const probesOf = (text: string, gen: string) =>
			parseLog(text).lines.filter((line) => line.gen === gen && line.text.startsWith("8515 probe"));
		const text = await logState(
			paths.stderrLog,
			(log) => gens.every((gen) => probesOf(log, gen).length >= 2),
			20_000,
		);
		const { lines, unprefixed } = parseLog(text);

		expect(unprefixed).toEqual([]);
		expect(new Set(gens).size).toBe(2);
		const childPids = gens.map((gen) => {
			const ready = lines.filter(
				(line) => line.gen === gen && line.text.startsWith("senpi rpc host ready on unix://"),
			);
			expect(ready).toHaveLength(1);
			const probes = probesOf(text, gen);
			expect(probes.map((line) => line.text)).toEqual(["8515 probe first line", "8515 probe second line"]);
			// The host child is its own writer: same generation as its supervisor, its own pid.
			expect(new Set(probes.map((line) => line.pid)).size).toBe(1);
			expect(probes[0]?.pid).not.toBe(ready[0]?.pid);
			return probes[0]?.pid;
		});
		expect(childPids[0]).not.toBe(childPids[1]);
	});
});
