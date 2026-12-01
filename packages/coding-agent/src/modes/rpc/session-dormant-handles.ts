/**
 * The handles this generation gave the parked sessions it lists (senpi#7609). A parked session's row names a handle
 * reserved from the registry, and the open that loads it uses that handle, so the session a client listed keeps the
 * handle it was listed under. The handle stays bound to the path for the whole open, which awaits before the session
 * shows in the registry: a listing in between names the same handle, never a second one. A handle serves one open:
 * once that open ends, loaded or refused, the binding is gone and the handle is never handed out again, so a later
 * listing of a session still parked reserves a new one.
 */
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RouterContext } from "./session-router-context.ts";

interface Bound {
	readonly handle: string;
	/** An open is loading the session under this handle; a second open of the path takes another. */
	opening: boolean;
}

interface DormantHandles {
	readonly byPath: Map<string, Bound>;
	readonly byHandle: Map<string, string>;
}

const books = new WeakMap<RouterContext, DormantHandles>();

function book(host: RouterContext): DormantHandles {
	let handles = books.get(host);
	if (handles === undefined) {
		handles = { byPath: new Map(), byHandle: new Map() };
		books.set(host, handles);
	}
	return handles;
}

const key = (sessionPath: string): string => canonicalSessionPath(sessionPath, outsideThisMachine);

function reserve(host: RouterContext, path: string): Bound | undefined {
	const handle = host.registry.reserveHandle?.();
	if (handle === undefined) return undefined;
	const bound = { handle, opening: false };
	const handles = book(host);
	handles.byPath.set(path, bound);
	handles.byHandle.set(handle, path);
	return bound;
}

/** The handle a dormant row of `sessionPath` is listed under, the one an open in flight loads it under included. */
export function dormantHandle(host: RouterContext, sessionPath: string): string | undefined {
	const path = key(sessionPath);
	return (book(host).byPath.get(path) ?? reserve(host, path))?.handle;
}

export function dormantPathOf(host: RouterContext, handle: string): string | undefined {
	return book(host).byHandle.get(handle);
}

/**
 * Runs the registry open of `sessionPath` under the predecessor route's handle, else under the path's dormant handle:
 * the listed one, or one bound now so a listing during the open names it. No dormant handle when the path is loaded
 * (the open attaches under the loaded session's own handle, or the registry refuses it) or another open of the path
 * holds the binding.
 */
export async function openUnderDormantHandle<T>(
	host: RouterContext,
	sessionPath: string | undefined,
	routed: string | undefined,
	openSession: (handle: string | undefined) => Promise<T>,
): Promise<T> {
	if (routed !== undefined || sessionPath === undefined) return openSession(routed);
	const path = key(sessionPath);
	if (host.registry.list().some((row) => row.sessionPath !== undefined && key(row.sessionPath) === path))
		return openSession(undefined);
	const handles = book(host);
	const bound = handles.byPath.get(path) ?? reserve(host, path);
	if (bound === undefined || bound.opening) return openSession(undefined);
	bound.opening = true;
	try {
		return await openSession(bound.handle);
	} finally {
		if (handles.byPath.get(path) === bound) handles.byPath.delete(path);
		handles.byHandle.delete(bound.handle);
	}
}
