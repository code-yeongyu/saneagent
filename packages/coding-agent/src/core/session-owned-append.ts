/**
 * Compare-and-append on a session file that another manager may append to at the same time (senpi#3904).
 *
 * Session writers share no lock: a flushed manager appends synchronously through O_APPEND, from this process or
 * another. Nothing can therefore give an adoption exclusive ownership of the file's tail, and a cut made after any
 * check could remove an entry another writer committed in between. So an adoption never cuts the file: it appends
 * only while the file still ends where it last left it, and when it fails part-way its bytes stay where they are.
 * A write that stopped part-way is completed, or, when the rest is refused, its line is ended, so the next writer's
 * entry starts on a line of its own; the loader skips the unparsable fragment.
 */
import type { FileHandle } from "fs/promises";
import { basename } from "path";

function sessionAppendError(code: string, message: string, cause?: unknown): Error {
	return Object.assign(new Error(`${code}: ${message}`, { cause }), { code });
}

async function holdsAt(handle: FileHandle, bytes: Buffer, position: number): Promise<boolean> {
	const found = Buffer.alloc(bytes.length);
	const { bytesRead } = await handle.read(found, 0, bytes.length, position);
	return bytesRead === bytes.length && found.equals(bytes);
}

/** The bytes one adoption appended through `handle`, which must be opened with O_APPEND. */
export class OwnedAppend {
	private readonly handle: FileHandle;
	private readonly sessionFile: string;
	private end: number;

	constructor(handle: FileHandle, sessionFile: string, start: number) {
		this.handle = handle;
		this.sessionFile = sessionFile;
		this.end = start;
	}

	/** Appends `bytes` (whole lines) after this adoption's last byte, or throws; it never removes a byte. */
	async append(bytes: Buffer): Promise<void> {
		if ((await this.handle.stat()).size !== this.end) throw this.advanced();
		let written = 0;
		while (written < bytes.length) {
			let taken: number;
			try {
				({ bytesWritten: taken } = await this.handle.write(bytes, written, bytes.length - written, null));
			} catch (error) {
				if (written === 0) throw error;
				throw await this.torn(written, bytes.length, error);
			}
			if (taken === 0) throw await this.torn(written, bytes.length, undefined);
			written += taken;
		}
		// Another writer's bytes landed before or inside this write: the entries stay where they landed.
		if (!(await holdsAt(this.handle, bytes, this.end))) throw this.advanced();
		this.end += bytes.length;
	}

	/** Ends the line a write left part-way, so whoever appends next starts a line of its own. */
	private async torn(written: number, total: number, cause: unknown): Promise<Error> {
		let ended = cause;
		try {
			await this.handle.write(Buffer.from("\n"), 0, 1, null);
		} catch (error) {
			ended = new AggregateError([cause, error].filter(Boolean), "the torn line could not be ended");
		}
		return sessionAppendError(
			"session_adoption_torn",
			`${basename(this.sessionFile)} took ${written} of ${total} bytes; they stay in place`,
			ended,
		);
	}

	private advanced(): Error {
		return sessionAppendError(
			"session_transcript_advanced",
			`another writer appended to ${basename(this.sessionFile)} while this session adopted its header`,
		);
	}
}
