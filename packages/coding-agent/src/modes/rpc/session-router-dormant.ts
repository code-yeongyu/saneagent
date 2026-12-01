/**
 * Retained sessions parked on this endpoint and not loaded (senpi#7609): a restart's park of a session with no work,
 * an idle-sweep park, an unload, and an inherited live park the restore has not reopened yet all end here alike. `list_sessions` keeps listing each one as a `dormant` row, so a
 * client that finds sessions through the listing still reaches it, and a command that brings work loads it under the
 * listed handle first. A read does not load it: it answers as for any handle nothing is loaded under.
 */
import { stat } from "node:fs/promises";
import { parseThreadSettledBy } from "../../core/session-settled.ts";
import { EMPTY_SESSION_CONTEXT } from "../../core/extensions/types.ts";
import { type HandoverParkedEntry, readHandoverParkedSessions } from "./host-handover-parked.ts";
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
 * Parks neither loaded nor routed here, nor held by a process that still runs them (a draining predecessor's resident
 * stamp). An inherited live park is one: until the restore reopens it, it is listed and woken like any other, so a
 * restarted host lists every retained session from its first `list_sessions` on.
 */
async function parksNotLoaded(host: RouterContext): Promise<HandoverParkedEntry[]> {
	const dir = host.handoverParkedDir;
	if (dir === undefined || host.draining) return [];
	const loaded = new Set(host.registry.list().flatMap((row) => (row.sessionPath ? [key(row.sessionPath)] : [])));
	const parks = (await readHandoverParkedSessions(dir)).filter(
		(park) => !loaded.has(key(park.sessionPath)) && host.routes.handleFor(park.sessionPath) === undefined,
	);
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

export async function dormantRows(host: RouterContext): Promise<RpcSessionRow[]> {
	const rows: RpcSessionRow[] = [];
	for (const park of await parksNotLoaded(host)) {
		const file = await stat(park.sessionPath).catch(() => undefined);
		// Read again after the await: a session loaded meanwhile is listed by its own row, never as a dormant one too.
		const loaded = host.registry
			.list()
			.some((row) => row.sessionPath !== undefined && key(row.sessionPath) === key(park.sessionPath));
		const sessionId = file === undefined || loaded ? undefined : dormantHandle(host, park.sessionPath);
		if (file !== undefined && sessionId !== undefined)
			rows.push(dormantRow(park, sessionId, Math.max(0, Math.round(Date.now() - file.mtimeMs))));
	}
	return rows;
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
