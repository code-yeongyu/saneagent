/**
 * Compare-and-append on a session file that another manager may append to at the same time (senpi#3904).
 *
 * Session writers share no lock: a flushed manager appends synchronously through O_APPEND. An adopting manager
 * therefore appends only while the file still ends where it last left it, and owns exactly the bytes it finds at that
 * position afterwards. Removing them (a failed or torn adoption) happens only while nothing follows them, so another
 * writer's committed entry is never cut. A check and the write it guards are separate syscalls, so a writer in another
 * process can still land between them; that write is detected afterwards and the adoption fails, leaving its bytes.
 */
import type { FileHandle } from "fs/promises";
import { basename } from "path";

function sessionAppendError(code: string, message: string): Error {
	return Object.assign(new Error(`${code}: ${message}`), { code });
}

async function holdsAt(handle: FileHandle, bytes: Buffer, position: number): Promise<boolean> {
	if (position < 0) return false;
	const found = Buffer.alloc(bytes.length);
	const { bytesRead } = await handle.read(found, 0, bytes.length, position);
	return bytesRead === bytes.length && found.equals(bytes);
}

/** The bytes one adoption appended through `handle`, which must be opened with O_APPEND. */
export class OwnedAppend {
	private readonly handle: FileHandle;
	private readonly sessionFile: string;
	private readonly start: number;
	private end: number;

	constructor(handle: FileHandle, sessionFile: string, start: number) {
		this.handle = handle;
		this.sessionFile = sessionFile;
		this.start = start;
		this.end = start;
	}

	async append(bytes: Buffer): Promise<void> {
		if ((await this.handle.stat()).size !== this.end) throw this.advanced();
		const { bytesWritten } = await this.handle.write(bytes, 0, bytes.length, null);
		const mine = bytes.subarray(0, bytesWritten);
		if (!(await holdsAt(this.handle, mine, this.end))) {
			// Another writer's bytes landed between the check and the write, so these follow them.
			const { size } = await this.handle.stat();
			if (await holdsAt(this.handle, mine, size - bytesWritten)) await this.handle.truncate(size - bytesWritten);
			throw this.advanced();
		}
		this.end += bytesWritten;
		if (bytesWritten < bytes.length) {
			throw sessionAppendError(
				"session_adoption_torn",
				`${basename(this.sessionFile)} took ${bytesWritten} of ${bytes.length} bytes`,
			);
		}
	}

	async rollBack(): Promise<void> {
		if (this.end === this.start) return;
		if ((await this.handle.stat()).size !== this.end) {
			throw sessionAppendError(
				"session_adoption_failed",
				`another writer appended after this session's entries in ${basename(this.sessionFile)}; they stay in place`,
			);
		}
		await this.handle.truncate(this.start);
		this.end = this.start;
	}

	private advanced(): Error {
		return sessionAppendError(
			"session_transcript_advanced",
			`another writer appended to ${basename(this.sessionFile)} while this session adopted its header`,
		);
	}
}
