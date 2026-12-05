import { writeSync } from "node:fs";

/**
 * One synchronous line, so a launcher exiting cannot truncate the caller's answer. A non-blocking pipe on fd 1 takes only
 * what its buffer holds per write (omo#14896: a list cut at 65,536 bytes), so the rest is written as the reader drains it.
 */
export function emit(payload: Record<string, unknown>): void {
	const line = Buffer.from(`${JSON.stringify(payload)}\n`);
	let written = 0;
	while (written < line.length) {
		try {
			written += writeSync(1, line, written);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
		}
	}
}
