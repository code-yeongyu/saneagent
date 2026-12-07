/**
 * Content-free disk observer for sessions that must leave no transcript: a digested tree snapshot, a marker scan and
 * the host diagnostic log's key allowlist. A test snapshots before and after a lifecycle; nothing here writes content.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** Every file and directory under `root` with each file's content digest: what a session could have left on disk. */
export async function tree(root: string): Promise<string[]> {
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	const listed = await Promise.all(
		entries.map(async (entry) => {
			const path = join(entry.parentPath, entry.name);
			// The host's diagnostic log is content-free (allowlisted keys, no message text) and is written for every
			// session, as the CLI's own --no-session writes it: its presence is compared, its growth is not.
			if (!entry.isFile() || relative(root, path) === join("agent", "logs", "session.log"))
				return relative(root, path);
			return `${relative(root, path)} ${createHash("sha256")
				.update(await readFile(path))
				.digest("hex")}`;
		}),
	);
	return listed.sort();
}

/** Every file under `root` whose bytes hold `marker`. */
export async function filesHolding(root: string, marker: string): Promise<string[]> {
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	const holding = await Promise.all(
		entries
			.filter((entry) => entry.isFile())
			.map(async (entry) => {
				const path = join(entry.parentPath, entry.name);
				return (await readFile(path, "utf8")).includes(marker) ? relative(root, path) : undefined;
			}),
	);
	return holding.filter((path) => path !== undefined);
}

/**
 * The keys a host diagnostic line may carry (`core/session-log.ts`). This is the privacy contract a memory-only session
 * relies on: its lines name its id and lifecycle stages, never its content (senpi#7567).
 */
export const SESSION_LOG_KEYS = new Set(
	"ts level event action attemptId disposition stage error mode count willRetry deferAdmission delivered restored cause accepted skipped rejectionCause reason durationMs kind retryable phase op bytes generation requestId tokens tokensBefore tokensAfter contextWindow attempt aborted sessionId role provider model source actor from to duringTurn persistDefault extension handlerEvent queuedId ageMs seat until shared toolCallId parentToolCallId toolName thresholdMs elapsedMs queueDepth queueHead".split(
		" ",
	),
);

export async function sessionLogLines(agentDir: string): Promise<string[]> {
	const text = await readFile(join(agentDir, "logs", "session.log"), "utf8").catch(() => "");
	return text.split("\n").filter((line) => line.length > 0);
}
