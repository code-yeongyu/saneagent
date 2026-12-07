/**
 * Retained sessions parked on this endpoint and not loaded (senpi#7609): a restart's park of a session with no work,
 * an idle-sweep park, an unload, and an inherited live park the restore has not reopened yet all end here alike. `list_sessions` keeps listing each one as a `dormant` row, so a
 * client that finds sessions through the listing still reaches it, and a command that brings work loads it under the
 * listed handle first. A read does not load it: it answers as for any handle nothing is loaded under.
 */
import { stat } from "node:fs/promises";
import { sessionIdFromFile } from "../../core/foreign-session-holders.ts";
import { parseThreadSettledBy } from "../../core/session-settled.ts";
import { describeRetirementFailure, readSessionRetirement, RetirementFault } from "../../core/session-retirement.ts";
import { EMPTY_SESSION_CONTEXT } from "../../core/extensions/types.ts";
import {
	clearParkedSessionIfUnchanged,
	type HandoverParkedEntry,
	readHandoverParkedSessions,
} from "./host-handover-parked.ts";
import { residentWriterProbe } from "./host-handover-resident-writer.ts";
import { classifyRpcMethod } from "./method-classes.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { ATTACH_GATE_EXEMPT } from "./session-attachment-gate.ts";
import { publishedSessionContext } from "./session-context-patch.ts";
import { dormantHandle, dormantPathOf } from "./session-dormant-handles.ts";
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RpcSessionRow } from "./session-registry-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { error } from "./session-router-errors.ts";
import { reopenParked } from "./session-router-reopen.ts";

const wakes = new WeakMap<RouterContext, Map<string, Promise<RpcResponse | undefined>>>();
const writerProbes = new WeakMap<RouterContext, ReturnType<typeof residentWriterProbe>>();

const key = (sessionPath: string): string => canonicalSessionPath(sessionPath, outsideThisMachine);

/**
 * Parks not held by a process that still runs them (a draining predecessor's resident stamp), and not retired: a retired
 * session's park is stale, so it is cleared here, where the listing and both wake paths read parks (senpi#8094). A park
 * whose retirement marker cannot be read throws the `RetirementFault` for `faults: "throw"` (the listing answers it
 * typed); any other failure to read one park (its session file unreadable) only leaves that park out, logged and never
 * woken unproven, as the restart restore keeps it closed (senpi#7622), so the other parks are still listed and woken.
 */
async function parksNotHeld(host: RouterContext, faults: "throw" | "skip" = "skip"): Promise<HandoverParkedEntry[]> {
	const dir = host.handoverParkedDir;
	if (dir === undefined || host.draining) return [];
	const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
	const kept: HandoverParkedEntry[] = [];
	for (const park of await unheldParks(host, dir)) {
		let retired: boolean;
		try {
			retired = agentDir !== undefined && (await retiredPark(agentDir, park)) !== undefined;
		} catch (cause) {
			if (cause instanceof RetirementFault && faults === "throw") throw cause;
			const why = cause instanceof RetirementFault ? describeRetirementFailure(cause).hostLog : String(cause);
			process.stderr.write(`senpi rpc kept parked session ${park.sessionPath} closed: ${why}\n`);
			continue;
		}
		if (retired) await clearParkedSessionIfUnchanged(dir, park);
		else kept.push(park);
	}
	return kept;
}

/** The durable id a park's session file names (the park's own when the file names none), when that session is retired. */
async function retiredPark(agentDir: string, park: HandoverParkedEntry): Promise<string | undefined> {
	const id = (await sessionIdFromFile(park.sessionPath)) ?? park.durableSessionId;
	return id !== undefined && (await readSessionRetirement(agentDir, id)) !== undefined ? id : undefined;
}

/**
 * `retire_session` drops the park of the session it retired at once, whichever path spelling the park was recorded under
 * (it is matched by the id its file names), so no listing or wake reads it again (senpi#8094).
 */
export async function clearRetiredParks(host: RouterContext, durableSessionId: string): Promise<void> {
	const dir = host.handoverParkedDir;
	const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
	if (dir === undefined || agentDir === undefined || host.draining) return;
	for (const park of await unheldParks(host, dir))
		// A park whose retirement cannot be read here is not this one's to clear; the listing reports it.
		if ((await retiredPark(agentDir, park).catch(() => undefined)) === durableSessionId)
			await clearParkedSessionIfUnchanged(dir, park);
}

async function unheldParks(host: RouterContext, dir: string): Promise<HandoverParkedEntry[]> {
	const parks = await readHandoverParkedSessions(dir);
	let alive = writerProbes.get(host);
	if (alive === undefined) {
		alive = residentWriterProbe();
		writerProbes.set(host, alive);
	}
	const probe = alive;
	const held = await Promise.all(
		parks.map((park) => (park.residentWriter === undefined ? false : probe(park.residentWriter))),
	);
	return parks.filter((_, index) => !held[index]);
}

/** A park routed to a predecessor or loaded under one of `rows` is that session's, never a dormant one. */
function parkIsUnloaded(host: RouterContext, park: HandoverParkedEntry, rows: readonly RpcSessionRow[]): boolean {
	const path = key(park.sessionPath);
	return (
		host.routes.handleFor(park.sessionPath) === undefined &&
		!rows.some((row) => row.sessionPath !== undefined && key(row.sessionPath) === path)
	);
}

/**
 * Parks neither loaded nor routed here, nor held by a process that still runs them. An inherited live park is one:
 * until the restore reopens it, it is listed and woken like any other, so a restarted host lists every retained
 * session from its first `list_sessions` on.
 */
async function parksNotLoaded(host: RouterContext): Promise<HandoverParkedEntry[]> {
	const parks = await parksNotHeld(host);
	const rows = host.registry.list();
	return parks.filter((park) => parkIsUnloaded(host, park, rows));
}

/** A park with its session file on disk, read ahead of the listing that decides whether it is dormant. */
export interface ListablePark {
	readonly park: HandoverParkedEntry;
	readonly mtimeMs: number;
}

/**
 * Every park a listing may name as dormant, with its file read. Whether it is dormant is decided by `dormantRows`
 * against the loaded rows the listing publishes, read after this resolves: a session whose open registers while these
 * reads are in flight (the restore's, a client's wake) is then listed once, by its loaded row (senpi#7615).
 */
export async function listableParks(host: RouterContext): Promise<ListablePark[]> {
	const listable: ListablePark[] = [];
	for (const park of await parksNotHeld(host, "throw")) {
		const file = await stat(park.sessionPath).catch(() => undefined);
		if (file !== undefined) listable.push({ park, mtimeMs: file.mtimeMs });
	}
	return listable;
}

/** The dormant rows of `parks` beside the loaded `rows` of the same listing; synchronous, so both are one snapshot. */
export function dormantRows(
	host: RouterContext,
	parks: readonly ListablePark[],
	rows: readonly RpcSessionRow[],
): RpcSessionRow[] {
	const now = Date.now();
	return parks.flatMap(({ park, mtimeMs }) => {
		const sessionId = parkIsUnloaded(host, park, rows) ? dormantHandle(host, park.sessionPath) : undefined;
		return sessionId === undefined ? [] : [dormantRow(park, sessionId, Math.max(0, Math.round(now - mtimeMs)))];
	});
}

function dormantRow(park: HandoverParkedEntry, sessionId: string, idleMs: number): RpcSessionRow {
	const listing = park.listing;
	const settled = listing?.settled === true;
	const settledBy = settled ? parseThreadSettledBy(listing?.settledBy) : undefined;
	return {
		sessionId,
		...(park.durableSessionId !== undefined ? { durableSessionId: park.durableSessionId } : {}),
		sessionPath: park.sessionPath,
		cwd: park.cwd ?? "",
		...(typeof listing?.name === "string" ? { name: listing.name } : {}),
		status: "open",
		attachments: 0,
		retain_on_disconnect: park.retainOnDisconnect,
		kind: park.sessionKind ?? "interactive",
		context: publishedSessionContext(park.sessionContext ?? EMPTY_SESSION_CONTEXT, park.contextOverlay),
		idleMs,
		tool_child: { state: "none" },
		archived: listing?.archived === true,
		settled,
		...(settledBy !== undefined ? { settledBy } : {}),
		activity: "idle",
		...(park.model !== undefined ? { model: { provider: park.model.provider, id: park.model.modelId } } : {}),
		dormant: true,
	};
}

function wake(host: RouterContext, park: HandoverParkedEntry): Promise<RpcResponse | undefined> {
	let inFlight = wakes.get(host);
	if (inFlight === undefined) {
		inFlight = new Map();
		wakes.set(host, inFlight);
	}
	const path = key(park.sessionPath);
	const running = inFlight.get(path);
	if (running !== undefined) return running;
	const woken = reopenParked(host, park, true).finally(() => inFlight.delete(path));
	inFlight.set(path, woken);
	return woken;
}

/**
 * A command naming a listed dormant handle, unless it is a read: resolves once the session is loaded under that
 * handle (undefined) or with the command's refusal when the open failed. Undefined for every other command.
 */
export function wakeForCommand(host: RouterContext, command: RpcCommand): Promise<RpcResponse | undefined> | undefined {
	const sessionId = "sessionId" in command ? command.sessionId : undefined;
	if (typeof sessionId !== "string" || host.registry.peek(sessionId) !== undefined) return undefined;
	const path = dormantPathOf(host, sessionId);
	if (path === undefined || (ATTACH_GATE_EXEMPT.has(command.type) && classifyRpcMethod(command) === "observe"))
		return undefined;
	return parksNotLoaded(host).then(async (parks) => {
		const park = parks.find((candidate) => key(candidate.sessionPath) === path);
		const refused = park === undefined ? undefined : await wake(host, park);
		return refused?.success === false ? error(command.id, command.type, refused.error) : undefined;
	});
}

/**
 * The handle of the parked session `durableSessionId` names once it is loaded here (an attach by durable id with a
 * handle from another generation); undefined when no park names it.
 */
export async function wakeByDurableId(host: RouterContext, durableSessionId: string): Promise<string | undefined> {
	const park = (await parksNotLoaded(host)).find((entry) => entry.durableSessionId === durableSessionId);
	if (park === undefined) return undefined;
	const refused = await wake(host, park);
	if (refused !== undefined) {
		const why = refused.success === false ? refused.error : "open_failed";
		process.stderr.write(`senpi rpc attach could not load parked session ${park.sessionPath}: ${why}\n`);
		return undefined;
	}
	return host.registry.list().find((row) => row.durableSessionId === durableSessionId)?.sessionId;
}
