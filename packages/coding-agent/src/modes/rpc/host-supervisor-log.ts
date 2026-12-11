import { writeSync } from "node:fs";
import { HOST_DAEMON_DIR_ENV, HOST_INSTANCE_ID_ENV, presentInstanceId } from "./host-identity-env.ts";

/**
 * Every generation of an endpoint - its supervisor and its host child, predecessor and successor alike - writes to
 * the one `<agentDir>/rpc-host-daemon/<id>/stderr.log` through an inherited fd 2. Each line written there starts
 * with when it was written, by which generation and by which process (`<ISO-8601> gen=<id[:8]> pid=<pid> `), so
 * overlapping generations stay apart in the shared file (senpi#8515).
 */

export interface LineState {
	atLineStart: boolean;
}

export function hostLogPrefix(instanceId: string, pid: number, now: Date = new Date()): string {
	return `${now.toISOString()} gen=${instanceId.slice(0, 8)} pid=${pid} `;
}

/** Prefixes every line that starts in `text`; `state` carries whether the previous write ended its line. */
export function prefixLines(text: string, prefix: () => string, state: LineState = { atLineStart: true }): string {
	let out = "";
	let start = 0;
	while (start < text.length) {
		if (state.atLineStart) out += prefix();
		const end = text.indexOf("\n", start);
		if (end === -1) {
			out += text.slice(start);
			state.atLineStart = false;
			return out;
		}
		out += text.slice(start, end + 1);
		state.atLineStart = true;
		start = end + 1;
	}
	return out;
}

// One fd 2 per process: the synchronous writer and `process.stderr` share where the last line ended.
const processLine: LineState = { atLineStart: true };
let processPrefix: (() => string) | undefined;

/** `text` as this process writes it to fd 2: prefixed once `installHostLogPrefix` named the generation. */
export function prefixHostLog(text: string): string {
	if (processPrefix === undefined) return text;
	try {
		return prefixLines(text, processPrefix, processLine);
	} catch {
		// A diagnostic outranks its decoration: a prefix that cannot be built (a failing clock) never drops the line.
		processLine.atLineStart = text.endsWith("\n");
		return text;
	}
}

/**
 * Names the generation this process writes the shared log for and prefixes everything it writes through
 * `process.stderr` from now on. Called once by the supervisor and once by its host child; a second call only
 * renames the generation.
 */
export function installHostLogPrefix(instanceId: string, pid: number = process.pid): void {
	const installed = processPrefix !== undefined;
	processPrefix = () => hostLogPrefix(instanceId, pid);
	if (installed) return;
	const stream = process.stderr;
	const write = stream.write.bind(stream);
	const decoder = new TextDecoder();
	stream.write = ((
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean => {
		const text =
			typeof chunk !== "string"
				? decoder.decode(chunk, { stream: true })
				: typeof encoding === "string" && encoding !== "utf8" && encoding !== "utf-8"
					? Buffer.from(chunk, encoding).toString("utf8")
					: chunk;
		const done = typeof encoding === "function" ? encoding : callback;
		return write(prefixHostLog(text), done);
	}) as typeof stream.write;
}

/**
 * Installs the prefix when this process is a supervised host child: its supervisor handed it the generation and the
 * daemon directory. Bare and stdio hosts write no shared log and stay unprefixed. Called from the import-time
 * bootstrap, whose lines precede the host's own start, and again from the host entry.
 */
export function installSupervisedHostLogPrefix(env: NodeJS.ProcessEnv = process.env): void {
	const instanceId = presentInstanceId(env[HOST_INSTANCE_ID_ENV]);
	if (instanceId !== undefined && env[HOST_DAEMON_DIR_ENV] !== undefined) installHostLogPrefix(instanceId);
}

/**
 * A detached daemon exiting right after an async stderr.write to a file can lose the output
 * entirely; the supervisor writes synchronously so its diagnostics always land.
 */
export function writeStderrLine(text: string): void {
	try {
		writeSync(2, prefixHostLog(`${text}\n`));
	} catch {
		/* fd 2 unavailable: nothing more we can do. */
	}
}

export function supervisorLog(message: string): void {
	writeStderrLine(`senpi rpc host supervisor: ${message}`);
}

export function writeHostReady(socket: string, coldStart: string, idleExitMs: number): void {
	writeStderrLine(
		`senpi rpc host ready on unix://${socket} (coldStart=${coldStart}, idleExitMs=${
			coldStart === "persistent" ? "never" : String(idleExitMs)
		})`,
	);
}

// Identity refusal loops share one process-local diagnostic budget, not a persisted latch.
const loggedUnknownIdentities = new Set<string>();

export function logUnknownHostIdentity(
	record: "legacy_host.pid" | "host.pid" | "session-path-claim",
	pid: number,
): void {
	const key = `${record}:${pid}`;
	if (loggedUnknownIdentities.has(key)) return;
	loggedUnknownIdentities.add(key);
	writeStderrLine(JSON.stringify({ event: "legacy_host_identity_unknown", record, pid }));
}

export function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}
