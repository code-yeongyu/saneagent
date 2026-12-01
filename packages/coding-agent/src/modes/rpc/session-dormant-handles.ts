/**
 * The handles this generation gave the parked sessions it lists (senpi#7609). A parked session's row names a handle
 * reserved from the registry, and the open that loads it uses that handle, so the session a client listed keeps the
 * handle it was listed under. A handle is taken by that open and never handed out again.
 */
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RouterContext } from "./session-router-context.ts";

interface DormantHandles {
	readonly byPath: Map<string, string>;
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

export function dormantHandle(host: RouterContext, sessionPath: string): string | undefined {
	const handles = book(host);
	const path = key(sessionPath);
	const known = handles.byPath.get(path);
	if (known !== undefined) return known;
	const reserved = host.registry.reserveHandle?.();
	if (reserved === undefined) return undefined;
	handles.byPath.set(path, reserved);
	handles.byHandle.set(reserved, path);
	return reserved;
}

export function dormantPathOf(host: RouterContext, handle: string): string | undefined {
	return book(host).byHandle.get(handle);
}

/** The handle an open of `sessionPath` loads the session under; the open takes it, so it is never listed again. */
export function takeDormantHandle(host: RouterContext, sessionPath: string | undefined): string | undefined {
	if (sessionPath === undefined) return undefined;
	const handles = book(host);
	const path = key(sessionPath);
	const handle = handles.byPath.get(path);
	if (handle === undefined) return undefined;
	handles.byPath.delete(path);
	handles.byHandle.delete(handle);
	return handle;
}
