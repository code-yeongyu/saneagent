/**
 * The handles this generation gave the parked sessions it lists (senpi#7609). A parked session's row names a handle
 * reserved from the registry, and the open that loads it uses that handle, so the session a client listed keeps the
 * handle it was listed under. The handle stays bound to the path for the whole open, which awaits before the session
 * shows in the registry: a listing in between names the same handle, never a second one. A handle is released once
 * its session is loaded and never handed out again; an open that fails leaves it to the dormant row.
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

/** The handle an open loads its session under, settled with whether that open loaded it. */
interface DormantHandleClaim {
	readonly handle: string | undefined;
	settle(loaded: boolean): void;
}

const books = new WeakMap<RouterContext, DormantHandles>();
const NO_CLAIM: DormantHandleClaim = { handle: undefined, settle: () => {} };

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

/**
 * The path's binding while its handle names no registry entry. A failed open can leave an entry under the handle (a
 * quarantined worker): that handle is taken, so the binding is dropped and never handed to another open.
 */
function freeBinding(host: RouterContext, path: string): Bound | undefined {
	const handles = book(host);
	const bound = handles.byPath.get(path);
	if (bound === undefined || bound.opening || host.registry.peek(bound.handle) === undefined) return bound;
	handles.byPath.delete(path);
	handles.byHandle.delete(bound.handle);
	return undefined;
}

/** The handle a dormant row of `sessionPath` is listed under, the one an open in flight loads it under included. */
export function dormantHandle(host: RouterContext, sessionPath: string): string | undefined {
	const path = key(sessionPath);
	return (freeBinding(host, path) ?? reserve(host, path))?.handle;
}

export function dormantPathOf(host: RouterContext, handle: string): string | undefined {
	return book(host).byHandle.get(handle);
}

/**
 * Binds the handle an open of `sessionPath` loads the session under: the listed one, else a new one (a listing during
 * the open must name it). Undefined when the path is loaded, the open attaching under the loaded session's own handle
 * or refused by the registry, and when another open of the path holds the binding.
 */
function claimDormantHandle(host: RouterContext, sessionPath: string | undefined): DormantHandleClaim {
	if (sessionPath === undefined) return NO_CLAIM;
	const path = key(sessionPath);
	if (host.registry.list().some((row) => row.sessionPath !== undefined && key(row.sessionPath) === path))
		return NO_CLAIM;
	const handles = book(host);
	const bound = freeBinding(host, path) ?? reserve(host, path);
	if (bound === undefined || bound.opening) return NO_CLAIM;
	bound.opening = true;
	return {
		handle: bound.handle,
		settle: (wasLoaded) => {
			bound.opening = false;
			if (!wasLoaded || handles.byPath.get(path) !== bound) return;
			handles.byPath.delete(path);
			handles.byHandle.delete(bound.handle);
		},
	};
}

/** Runs the registry open of `sessionPath` under the predecessor route's handle, else under its bound dormant one. */
export async function openUnderDormantHandle<T>(
	host: RouterContext,
	sessionPath: string | undefined,
	routed: string | undefined,
	openSession: (handle: string | undefined) => Promise<T>,
): Promise<T> {
	if (routed !== undefined) return openSession(routed);
	const claim = claimDormantHandle(host, sessionPath);
	try {
		const opened = await openSession(claim.handle);
		claim.settle(true);
		return opened;
	} catch (cause) {
		claim.settle(false);
		throw cause;
	}
}
