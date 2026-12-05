/**
 * The handoff-parked residency record: the set of sessions a predecessor host held resident and
 * parked with `handoff_parked` (or its idle sweep), persisted so the SUCCESSOR can reopen them by
 * path with the same durable session id (senpi#3282).
 *
 * A `retain_on_disconnect` session must survive EVERY generation. Each parked session is ONE file
 * (`<daemonDir>/handover-parked/<sha>.json`) written atomically, so a successor removes exactly the
 * entry it reopened and nothing else - a predecessor that parks another session concurrently cannot
 * be clobbered by that removal, across processes. This per-entry shape is the cross-process guard:
 * there is no shared list file to read-merge-write, so there is no lost update to lock against.
 * The predecessor appends an entry (awaited, in-process mutex so two parks in one host keep both);
 * the successor reopens each entry with the same durable id and `retain_on_disconnect` and deletes
 * ONLY that entry's file after success (crash-safe, at most once, never lost). An entry whose
 * session file is gone is dropped, never retried.
 */
import { createHash } from "node:crypto";
import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { isTelemetryConsent, type TelemetryConsent } from "../../core/telemetry-consent.ts";
import type { ThreadSettledBy } from "../../core/session-settled.ts";
import { existsSync, renameSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRetryFallbackProfile } from "../../core/agent-session-runtime.ts";
import { type SessionPersona, sessionPersonaError } from "../../core/session-persona.ts";
import type { BrowserEngine } from "../../core/browser-engine.ts";
import type { PromptSurface } from "../../core/dynamic-prompt/types.ts";
import { parsePermissionPresetName } from "../../core/extensions/builtin/permission-system/cli.ts";
import type { SessionContext, SessionKind } from "../../core/extensions/types.ts";
import {
	sessionAutoTitleError,
	sessionBrowserEngineError,
	sessionContextError,
	sessionKindError,
	sessionPromptSurfaceError,
	sessionRetryFallbackError,
} from "./rpc-input-validation.ts";
import { type SessionEnv, sessionEnvShapeError } from "./session-caller-env.ts";
import { applyContextPatch, type SessionContextOverlay } from "./session-context-patch.ts";
import { isResidentWriter, type ResidentWriter } from "./host-handover-resident-writer.ts";

export interface HandoverParkedEntry {
	readonly sessionPath: string;
	readonly durableSessionId?: string;
	readonly retainOnDisconnect: boolean;
	readonly cwd?: string;
	readonly model?: { readonly provider: string; readonly modelId: string };
	readonly thinkingLevel?: string;
	/**
	 * The session's launch-profile choices a client-less reopen has no other source for: without them
	 * the successor opens the session under the host defaults, and an `ask` session runs gated tools
	 * without asking (senpi#3364).
	 */
	readonly permissionPreset?: string;
	readonly promptSurface?: PromptSurface;
	readonly browserEngine?: BrowserEngine;
	/**
	 * The rest of the client's `open_session` choices, so the successor reopens the session through
	 * the same open as any client would (senpi#3368): its visibility class (a worker stays invisible by
	 * default, I4), the CLIENT part of its context (the host-owned keys are the successor's own and
	 * are re-merged on open), its auto-titling and its retry fallback.
	 */
	readonly sessionKind?: SessionKind;
	readonly sessionContext?: SessionContext;
	readonly contextOverlay?: SessionContextOverlay;
	readonly autoTitle?: boolean;
	readonly retryFallback?: SessionRetryFallbackProfile;
	/** The session's instructions and tool policy (omo#13057): a successor never reopens it with a wider tool surface. */
	readonly persona?: SessionPersona;
	/** The run asked for a designated answerer (senpi#7572): its successor reopens it with no answerer. The flag only. */
	readonly designatedAnswerer?: true;
	/** The session's own caller env (senpi#4381); it follows the session, never the generation's process. */
	readonly sessionEnv?: SessionEnv;
	/** The standing telemetry answer of the session's callers (senpi#7446); a reopen never grants by losing it. */
	readonly telemetryConsent?: TelemetryConsent;
	/**
	 * The host instance that wrote the park. Its own reopen watch skips it: the park is for the NEXT
	 * generation, and a host reopening what it just idle-parked races the client's reopen (senpi#3485).
	 * Absent on entries an older generation wrote, which every reader treats as a predecessor's park.
	 */
	readonly parkedBy?: string;
	/**
	 * Present while the session is open on its host (senpi#6190); a park drops it. A successor reopens a stamped
	 * entry only once that writer process is gone, so it never opens a session its live predecessor still holds.
	 */
	readonly residentWriter?: ResidentWriter;
	/**
	 * The session was loaded when the host that wrote this entry ended (senpi#7020): resident, parked by a handoff
	 * drain, or parked by a clean stop. A successor reopens a live session as that host left it, releasing only the hold
	 * the restart caused; an entry without it (an idle-sweep park, an unload, an older host) reopens dormant.
	 */
	readonly live?: true;
	/**
	 * What the session file said for its `list_sessions` row when the entry was written (senpi#7609): the row of a parked
	 * session shows it, since no runtime is loaded to read the file. Read leniently; a malformed one is ignored.
	 */
	readonly listing?: ParkedListing;
}

/** The row fields only the session file knows: its name, archived flag and Done flag. */
export interface ParkedListing {
	readonly name?: string;
	readonly archived: boolean;
	readonly settled: boolean;
	readonly settledBy?: ThreadSettledBy;
}

const recordDir = (daemonDir: string): string => join(daemonDir, "handover-parked");

const entryFile = (daemonDir: string, sessionPath: string): string =>
	join(recordDir(daemonDir), `${createHash("sha256").update(sessionPath, "utf8").digest("hex").slice(0, 16)}.json`);

let mutationChain: Promise<void> = Promise.resolve();

function enqueueMutation(mutation: () => Promise<void>): Promise<void> {
	const next = mutationChain.then(mutation, mutation);
	mutationChain = next.catch(() => {});
	return next;
}

export function isHandoverParkedEntry(value: unknown): value is HandoverParkedEntry {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.sessionPath === "string" &&
		typeof record.retainOnDisconnect === "boolean" &&
		(record.durableSessionId === undefined || typeof record.durableSessionId === "string") &&
		(record.cwd === undefined || typeof record.cwd === "string") &&
		(record.parkedBy === undefined || typeof record.parkedBy === "string") &&
		(record.residentWriter === undefined || isResidentWriter(record.residentWriter)) &&
		(record.live === undefined || record.live === true) &&
		(record.thinkingLevel === undefined || typeof record.thinkingLevel === "string") &&
		(record.permissionPreset === undefined ||
			(typeof record.permissionPreset === "string" &&
				parsePermissionPresetName(record.permissionPreset) !== undefined)) &&
		sessionPromptSurfaceError(record.promptSurface) === undefined &&
		sessionBrowserEngineError(record.browserEngine) === undefined &&
		sessionKindError(record.sessionKind) === undefined &&
		sessionContextError(record.sessionContext) === undefined &&
		(record.contextOverlay === undefined || !("refusal" in applyContextPatch(undefined, record.contextOverlay))) &&
		sessionAutoTitleError(record.autoTitle) === undefined &&
		sessionRetryFallbackError(record.retryFallback) === undefined &&
		sessionPersonaError(record.persona) === undefined &&
		(record.designatedAnswerer === undefined || record.designatedAnswerer === true) &&
		sessionEnvShapeError(record.sessionEnv) === undefined &&
		(record.telemetryConsent === undefined || isTelemetryConsent(record.telemetryConsent)) &&
		(record.model === undefined ||
			(typeof record.model === "object" &&
				record.model !== null &&
				typeof (record.model as Record<string, unknown>).provider === "string" &&
				typeof (record.model as Record<string, unknown>).modelId === "string"))
	);
}

async function writeEntryFile(daemonDir: string, entry: HandoverParkedEntry): Promise<void> {
	await mkdir(recordDir(daemonDir), { recursive: true, mode: 0o700 });
	const file = entryFile(daemonDir, entry.sessionPath);
	const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
	await writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}

export function recordHandoverParkedSession(daemonDir: string, entry: HandoverParkedEntry): Promise<void> {
	return enqueueMutation(() => writeEntryFile(daemonDir, entry));
}

export async function readHandoverParkedSessions(daemonDir: string): Promise<readonly HandoverParkedEntry[]> {
	let names: string[];
	try {
		names = (await readdir(recordDir(daemonDir))).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const entries: HandoverParkedEntry[] = [];
	for (const name of names) {
		const file = join(recordDir(daemonDir), name);
		try {
			const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
			if (isHandoverParkedEntry(parsed)) entries.push(parsed);
			// A well-formed JSON value that fails the shape check is not corrupt: it may be an entry a
			// different-version generation wrote (a rollback handover). Leave it alone.
		} catch (cause) {
			// Writes are atomic (renameSync), so a torn write cannot happen; only a genuinely corrupt
			// payload (SyntaxError) is dropped. ENOENT is a normal race with a concurrent clear, and
			// EMFILE/EACCES are transient - dropping an entry for any of those loses a retained session
			// for good. On any of those, skip the entry and leave the file for the next read.
			if (cause instanceof SyntaxError) {
				process.stderr.write(`senpi rpc handover-parked entry ${name} is corrupt; dropping it\n`);
				await rm(file, { force: true });
			}
		}
	}
	return entries;
}

export function clearHandoverParkedSession(daemonDir: string, sessionPath: string): Promise<void> {
	return enqueueMutation(() => rm(entryFile(daemonDir, sessionPath), { force: true }));
}

/**
 * Clears an inherited entry after its reopen, unless the reopen re-recorded it as resident on
 * `holder` (a retained session is recorded by the host it is open on, so the next start reopens it).
 */
export function clearInheritedParkedSession(
	daemonDir: string,
	sessionPath: string,
	holder: string | undefined,
): Promise<void> {
	return enqueueMutation(async () => {
		const file = entryFile(daemonDir, sessionPath);
		if (holder !== undefined) {
			const recorded: unknown = await readFile(file, "utf8").then(
				(text) => JSON.parse(text),
				() => undefined,
			);
			if (isHandoverParkedEntry(recorded) && recorded.parkedBy === holder) return;
		}
		await rm(file, { force: true });
	});
}

/**
 * senpi#7609: rewrites the inherited live park `read` as a plain park (no `live`, no `residentWriter`), the state an
 * idle sweep leaves, so no later generation reopens it by itself. Resolves false, writing nothing, when the entry on
 * disk is no longer exactly `read`: a client's open or close in between wins.
 */
export function parkWithoutWork(daemonDir: string, read: HandoverParkedEntry): Promise<boolean> {
	let rewritten = false;
	return enqueueMutation(async () => {
		const recorded: unknown = await readFile(entryFile(daemonDir, read.sessionPath), "utf8")
			.then((text): unknown => JSON.parse(text))
			.catch(() => undefined);
		if (JSON.stringify(recorded) !== JSON.stringify(read)) return;
		const { live: _live, residentWriter: _writer, ...plain } = read;
		await writeEntryFile(daemonDir, plain);
		rewritten = true;
	}).then(() => rewritten);
}

/**
 * Clears the park `read` only while the entry on disk is still exactly `read`: an open that re-recorded the session in
 * between (an explicit reopen of a retired session) keeps its new record (senpi#8094 review).
 */
export function clearParkedSessionIfUnchanged(daemonDir: string, read: HandoverParkedEntry): Promise<void> {
	return enqueueMutation(async () => {
		const file = entryFile(daemonDir, read.sessionPath);
		const recorded: unknown = await readFile(file, "utf8")
			.then((text): unknown => JSON.parse(text))
			.catch(() => undefined);
		if (JSON.stringify(recorded) === JSON.stringify(read)) await rm(file, { force: true });
	});
}

export function dropHandoverParkedSessionIfFileGone(daemonDir: string, sessionPath: string): Promise<void> {
	if (automountTriggerPathSync(sessionPath) === undefined && existsSync(sessionPath)) return Promise.resolve();
	return clearHandoverParkedSession(daemonDir, sessionPath);
}
