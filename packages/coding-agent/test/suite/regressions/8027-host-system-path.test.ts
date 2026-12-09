import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeHostSystemPath, type SystemPathFiles } from "../../../src/modes/rpc/host-system-path.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";
import { assertWorkspaceBuildPrerequisite } from "../../support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

// senpi#8027: a host launched with a minimal PATH (launchd, an app) gave every session "command not found" for
// scutil, sysctl and lsof on macOS. The host now appends path_helper's directories once at startup.

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const repoDir = resolve(packageDir, "..", "..");
const WAIT_MS = 25_000;
// senpi#8442: the host's own startup and session creation, two answers bounded by WAIT_MS each, plus spawn slack.
const SESSION_BOUND_MS = 2 * WAIT_MS + 10_000;

function files(entries: Record<string, string>): SystemPathFiles {
	return {
		readFile: async (path) => entries[path],
		readDir: async (path) =>
			Object.keys(entries)
				.filter((file) => dirname(file) === path)
				.map((file) => file.slice(path.length + 1)),
	};
}

const unreadable: SystemPathFiles = {
	readFile: () => Promise.reject(new Error("a non-darwin host must not read path_helper's files")),
	readDir: () => Promise.reject(new Error("a non-darwin host must not read path_helper's files")),
};

describe("normalizeHostSystemPath", () => {
	it("appends the missing /etc/paths and /etc/paths.d entries after the launcher's own, once each", async () => {
		const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
		await normalizeHostSystemPath(
			env,
			"darwin",
			files({
				"/etc/paths": "/usr/local/bin\n/usr/bin\n/bin\n/usr/sbin\n/sbin\n",
				"/etc/paths.d/20-late": "/opt/late\n",
				"/etc/paths.d/10-early": "  /opt/early  \n\n/usr/sbin\n/opt/late\n",
			}),
		);
		expect(env.PATH).toBe("/usr/bin:/bin:/usr/local/bin:/usr/sbin:/sbin:/opt/early:/opt/late");
	});

	it("gives a host launched without PATH the system directories, and leaves a complete PATH as it was", async () => {
		const system = files({ "/etc/paths": "/usr/bin\n/bin\n/usr/sbin\n/sbin\n" });
		const empty: NodeJS.ProcessEnv = {};
		await normalizeHostSystemPath(empty, "darwin", system);
		expect(empty.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
		const complete: NodeJS.ProcessEnv = { PATH: "/sbin:/usr/sbin:/bin:/usr/bin" };
		await normalizeHostSystemPath(complete, "darwin", system);
		expect(complete.PATH).toBe("/sbin:/usr/sbin:/bin:/usr/bin");
	});

	it.each(["linux", "win32", "freebsd"] as const)("leaves %s untouched", async (platform) => {
		const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
		await normalizeHostSystemPath(env, platform, unreadable);
		expect(env).toEqual({ PATH: "/usr/bin:/bin" });
	});
});

type WireRecord = Record<string, unknown>;

const PROBE_CELL = [
	'const shell = await tool.bash({ command: "command -v sysctl || echo sysctl-missing; echo \\"BASH_PATH=$PATH\\"" });',
	'return "KERNEL_PATH=" + process.env.PATH + "\\n" + shell.text;',
].join("\n");

/** A file-backed extension: the session's model is a faux one whose first answer runs PROBE_CELL. */
function probeExtension(): string {
	const ai = JSON.stringify(join(repoDir, "packages", "ai", "dist", "index.js"));
	const call = JSON.stringify({ language: "js", code: PROBE_CELL, summary: "PATH probe" });
	return [
		`import "../8027-phase-marker.mjs";`,
		`import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${ai};`,
		`const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: false, contextWindow: 128000 }] });`,
		`faux.setResponses([fauxAssistantMessage(fauxToolCall("eval", ${call}), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);`,
		// senpi#8045: phase markers the test stamps with their offset from spawn.
		'const phase = (name) => process.stderr.write("8027-phase " + name + "\\n");',
		'phase("extension-module-evaluated");',
		"export default function pathProbe(pi) {",
		'\tphase("extension-factory-start");',
		"\tpi.registerProvider(faux.provider);",
		'\tpi.on("session_start", () => phase("session-start"));',
		"}",
	].join("\n");
}

const hosts: ChildProcessWithoutNullStreams[] = [];
const scratches: string[] = [];
async function releaseHosts(): Promise<void> {
	// A killed host can still be writing its scratch dir until it exits; removing it before then raced (ENOTEMPTY).
	await Promise.all(
		hosts.splice(0).map((host) => {
			if (host.exitCode !== null || host.signalCode !== null) return Promise.resolve();
			const exited = new Promise<void>((resolve) => host.once("exit", () => resolve()));
			host.kill("SIGKILL");
			return exited;
		}),
	);
	for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true });
}

function startHost(launchPath: string) {
	const scratch = mkdtempSync(join(tmpdir(), "senpi-8027-"));
	scratches.push(scratch);
	const agentDir = join(scratch, "agent");
	const cwd = join(scratch, "cwd");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
	writeFileSync(
		join(agentDir, "8027-phase-marker.mjs"),
		'process.stderr.write("8027-phase import-graph-linked\\n");\n',
	);
	writeFileSync(join(agentDir, "extensions", "path-probe.ts"), probeExtension());
	const host = spawn(process.execPath, [join(packageDir, "dist", "cli.js"), "--mode", "rpc", "--multi-session"], {
		cwd,
		env: {
			...hostSpawnEnv(),
			SENPI_CODING_AGENT_DIR: agentDir,
			SENPI_PTY_FORCE_PIPE: "1",
			NO_COLOR: "1",
			PATH: launchPath,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	hosts.push(host);
	const records: WireRecord[] = [];
	const waiters: Array<{ match: (record: WireRecord) => boolean; done: (record: WireRecord) => void }> = [];
	// senpi#8045: every chunk carries its offset from spawn, so a timeout shows which startup phase spent the wait.
	const spawnedAt = performance.now();
	let transcript = "";
	const phases: string[] = [];
	const seenTypes = new Set<string>();
	const stamp = (stream: string, chunk: Buffer) => {
		const at = Math.round(performance.now() - spawnedAt);
		transcript += `[+${at}ms ${stream}] ${String(chunk)}`;
		if (phases.length === 0) phases.push(`first-output=+${at}ms`);
		for (const match of String(chunk).matchAll(/8027-phase (\S+)/g)) phases.push(`${match[1]}=+${at}ms`);
	};
	let buffer = "";
	host.stderr.on("data", (chunk: Buffer) => stamp("stderr", chunk));
	host.stdout.on("data", (chunk: Buffer) => {
		stamp("stdout", chunk);
		buffer += String(chunk);
		for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (!line.startsWith("{")) continue;
			const record = JSON.parse(line) as WireRecord;
			records.push(record);
			if (typeof record.type === "string" && !seenTypes.has(record.type)) {
				seenTypes.add(record.type);
				phases.push(`${record.type}=+${Math.round(performance.now() - spawnedAt)}ms`);
			}
			for (const waiter of waiters.filter((candidate) => candidate.match(record))) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.done(record);
			}
		}
	});
	const next = (match: (record: WireRecord) => boolean, what: string): Promise<WireRecord> => {
		const seen = records.find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise((done, fail) => {
			const timer = setTimeout(() => fail(new Error(`no ${what} within ${WAIT_MS}ms\n${transcript}`)), WAIT_MS);
			waiters.push({
				match,
				done: (record) => {
					clearTimeout(timer);
					done(record);
				},
			});
			host.once("exit", (code) => fail(new Error(`host exited ${code} before ${what}\n${transcript}`)));
		});
	};
	let serial = 0;
	const send = async (command: WireRecord): Promise<WireRecord> => {
		const id = `8027-${++serial}`;
		const sentAt = Math.round(performance.now() - spawnedAt);
		transcript += `[+${sentAt}ms sent] ${String(command.type)} ${id}\n`;
		host.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		const answer = await next((record) => record.type === "response" && record.id === id, `answer to ${id}`);
		// senpi#8045: printed on success too, so a passing run shows how close each answer came to WAIT_MS.
		process.stderr.write(
			`8027-timing ${String(command.type)} sent=+${sentAt}ms answered=+${Math.round(performance.now() - spawnedAt)}ms phases: ${phases.join(" ")}\n`,
		);
		expect(answer, transcript).toMatchObject({ success: true });
		return answer;
	};
	return { send, next };
}

type ProbeSession = { host: ReturnType<typeof startHost>; sessionId: string };

/** The probe's precondition: a started host with an open session. Its cost is startup, not the PATH behavior. */
async function openProbeSession(launchPath: string): Promise<ProbeSession> {
	const host = startHost(launchPath);
	// senpi#8045: answered by the host before any session or extension exists, so its offset is host startup alone.
	await host.send({ type: "get_protocol_info" });
	const opened = await host.send({ type: "open_session" });
	return { host, sessionId: (opened.data as { sessionId: string }).sessionId };
}

/** The probe cell's output, read from the eval tool's result as the session reported it. */
async function probe({ host, sessionId }: ProbeSession) {
	await host.send({ type: "prompt", sessionId, message: "Probe PATH." });
	const ended = await host.next(
		(record) => record.type === "tool_execution_end" && record.toolName === "eval" && record.sessionId === sessionId,
		"eval tool end",
	);
	const { content } = ended.result as { content: ReadonlyArray<{ text?: string }> };
	const text = content.map((block) => block.text ?? "").join("\n");
	// A cell's returned string arrives JSON-quoted: its line breaks are the two characters `\n`.
	const lines = text.split(/\\n|\n/).map((line) => line.replace(/^"|"$/g, "").trim());
	const after = (prefix: string) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) ?? "";
	const bashAt = lines.findIndex((line) => line.startsWith("BASH_PATH="));
	return { text, kernelPath: after("KERNEL_PATH="), sysctl: lines[bashAt - 1] ?? "", bashPath: after("BASH_PATH=") };
}

describe.skipIf(process.platform === "win32")("a host launched with a launchd-style PATH", () => {
	const launchPath = `${dirname(process.execPath)}:/usr/bin:/bin`;
	let session: ProbeSession;

	// senpi#8442: a cold CLI host on a slow runner spent up to 16 s before its first answer, inside the test's 30 s
	// timer. The host and its session start here, under their own bound; each test times only the probe itself.
	beforeAll(async () => {
		session = await openProbeSession(launchPath);
	}, SESSION_BOUND_MS);
	// Also after a failed setup: the host a test would have used is stopped and its scratch removed.
	afterAll(releaseHosts);

	it.runIf(process.platform === "darwin")(
		"resolves sysctl in tool.bash and gives eval kernels the system directories",
		async () => {
			const seen = await probe(session);
			expect(seen.sysctl, seen.text).toBe("/usr/sbin/sysctl");
			for (const path of [seen.kernelPath, seen.bashPath]) {
				expect(path.includes(`:${launchPath}:`), seen.text).toBe(true);
				expect(path.split(":"), seen.text).toEqual(expect.arrayContaining(["/usr/sbin", "/sbin"]));
			}
		},
	);

	it.skipIf(process.platform === "darwin")("keeps the launcher's PATH exactly on other platforms", async () => {
		const seen = await probe(session);
		// The host's kill-guard shims go first on every platform; the launcher's PATH follows them unchanged.
		for (const path of [seen.kernelPath, seen.bashPath])
			expect(path.endsWith(`:${launchPath}`), seen.text).toBe(true);
	});
});
