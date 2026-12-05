import { existsSync } from "node:fs";
import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { dirname } from "node:path";
import { assertValidSessionId, SessionManager } from "../../core/session-manager.ts";
import { sessionFilesCarrying } from "./find-session.ts";
import type { RpcClient } from "./rpc-client.ts";
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";

/** Routing handles last one host epoch; keep a durable id or path across parking and handoff. */
export type SessionRef = string;

export type SessionRow = Awaited<ReturnType<RpcClient["listSessions"]>>[number];

/**
 * Where a reference points. `parked` is a session the host has not loaded (idle park, handoff, a `dormant` row of
 * senpi#7609) whose transcript still exists; `open_session { sessionPath }` resumes it, retained.
 */
export type ResolvedSessionRef =
	| { readonly kind: "live"; readonly row: SessionRow }
	| { readonly kind: "parked"; readonly sessionPath: string; readonly cwd: string; readonly durableSessionId: string }
	| { readonly kind: "ambiguous"; readonly candidates: readonly string[] }
	| { readonly kind: "unknown" };

type Transcript = { readonly path: string; readonly cwd: string; readonly id: string };

/** Resolve anew on every invocation: a durable session can have a new routing handle. */
export async function resolveSessionRef(
	client: Pick<RpcClient, "listSessions">,
	ref: SessionRef,
	agentDir: string,
): Promise<ResolvedSessionRef> {
	const rows = await client.listSessions();
	const handle = rows.find((row) => row.sessionId === ref);
	if (handle) return fromRow(handle);
	if (isSessionId(ref)) {
		const byId = await resolveDurableId(ref, rows, agentDir);
		if (byId) return byId;
	}
	const named = rows.filter((row) => row.name === ref);
	if (named.length > 1) return { kind: "ambiguous", candidates: named.map((row) => row.sessionId) };
	const live = named[0] ?? rows.find((row) => row.sessionPath !== undefined && samePath(row.sessionPath, ref));
	if (live) return fromRow(live);
	return looksLikePath(ref) ? parkedByPath(ref) : { kind: "unknown" };
}

/** A dormant row (senpi#7609) is a parked session the host lists without loading it: it resumes as any park does. */
function fromRow(row: SessionRow): ResolvedSessionRef {
	if (Reflect.get(row, "dormant") === true && row.sessionPath !== undefined && row.durableSessionId !== undefined)
		return parked({ path: row.sessionPath, cwd: row.cwd, id: row.durableSessionId });
	return { kind: "live", row };
}

/**
 * A durable id names ONE session only when every live row and every transcript carrying it is the
 * same file: two transcripts with one id (a caller-minted id reused while the first was parked) are
 * refused rather than resolved to whichever is listed first.
 */
async function resolveDurableId(
	id: string,
	rows: readonly SessionRow[],
	agentDir: string,
): Promise<ResolvedSessionRef | undefined> {
	const liveRows = rows.filter((row) => row.durableSessionId === id);
	// find_session's own lookup (senpi#6973): the same folders, the sessions root included, and the same file bound.
	const transcripts = (await sessionFilesCarrying(agentDir, id)).map(({ file, cwd }) => ({ path: file, cwd, id }));
	const files = new Set([
		...liveRows.map((row) =>
			row.sessionPath === undefined ? row.sessionId : canonicalSessionPath(row.sessionPath, outsideThisMachine),
		),
		...transcripts.map((session) => canonicalSessionPath(session.path, outsideThisMachine)),
	]);
	if (files.size > 1) return { kind: "ambiguous", candidates: [...files] };
	if (liveRows[0]) return fromRow(liveRows[0]);
	return transcripts[0] ? parked(transcripts[0]) : undefined;
}

function isSessionId(ref: string): boolean {
	try {
		assertValidSessionId(ref);
		return true;
	} catch {
		return false;
	}
}

function looksLikePath(ref: string): boolean {
	return ref.includes("/") || ref.includes("\\") || ref.endsWith(".jsonl");
}

async function parkedByPath(ref: string): Promise<ResolvedSessionRef> {
	const path = canonicalSessionPath(ref, outsideThisMachine);
	if (automountTriggerPathSync(path) !== undefined || !existsSync(path)) return { kind: "unknown" };
	const info = (await SessionManager.listAll(dirname(path))).find((session) => samePath(session.path, path));
	return info ? parked(info) : { kind: "unknown" };
}

function parked(info: Transcript): ResolvedSessionRef {
	return { kind: "parked", sessionPath: info.path, cwd: info.cwd, durableSessionId: info.id };
}

function samePath(left: string, right: string): boolean {
	return canonicalSessionPath(left, outsideThisMachine) === canonicalSessionPath(right, outsideThisMachine);
}
