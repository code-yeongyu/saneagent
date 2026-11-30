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
