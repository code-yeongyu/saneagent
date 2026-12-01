/**
 * Errors of the asynchronous session body reads (senpi#3968). A read never resolves with a placeholder: it answers with
 * the bodies, or rejects with one of these (or with its signal's reason when the caller aborted it).
 */

/** The session was disposed (unload, switch, reload, close) while the read was pending, or before it started. */
export class SessionDisposedError extends Error {
	constructor(message = "The session was disposed before the read finished") {
		super(message);
		this.name = "SessionDisposedError";
	}
}

/**
 * A caller used the result of an async read as if the read were synchronous: it iterated the Promise, called an array
 * method on it or read a field of it (senpi#7941). Extensions written for the synchronous Pi SessionManager API hit
 * this; the fix is to `await` the read.
 */
export class SessionReadNotAwaitedError extends Error {
	readonly code = "session_read_not_awaited";
	readonly method: string;

	constructor(method: string) {
		super(
			`SessionManager.${method}() returns a Promise since senpi 2026.11.29-4 (session bodies stay on disk): await it. ` +
				"Code written for the synchronous Pi SessionManager API must be updated.",
		);
		this.name = "SessionReadNotAwaitedError";
		this.method = method;
	}
}

/** The session file no longer holds a body its index recorded, even after the file was indexed again. */
export class SessionTranscriptUnreadableError extends Error {
	readonly entryId: string;

	constructor(entryId: string, cause?: unknown) {
		super(
			`The session file no longer holds the body of entry ${entryId} (deleted, truncated or rewritten)`,
			cause === undefined ? undefined : { cause },
		);
		this.name = "SessionTranscriptUnreadableError";
		this.entryId = entryId;
	}
}
