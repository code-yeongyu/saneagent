import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

// The CJS object: an ESM import here would fix Bun's worker_threads namespace before cell ownership patches it (senpi#4527).
const { Worker } = process.getBuiltinModule("node:worker_threads");

const CONTROL_READER = `const { readSync } = require("node:fs");
const { StringDecoder } = require("node:string_decoder");
const { parentPort, workerData } = require("node:worker_threads");
const pause = new Int32Array(new SharedArrayBuffer(4));
const decoder = new StringDecoder("utf8");
const buffer = Buffer.alloc(1 << 16);
for (;;) {
	let read;
	try {
		read = readSync(workerData.fd, buffer, 0, buffer.length, null);
	} catch (error) {
		if (error && error.code === "EAGAIN") { Atomics.wait(pause, 0, 0, 2); continue; }
		read = 0;
	}
	if (read === 0) break;
	parentPort.postMessage(decoder.write(buffer.subarray(0, read)));
}
parentPort.postMessage(null);`;

/**
 * Reads the process kernel's control channel line by line and calls `onEnd` at end-of-file (the host is gone).
 *
 * On a private fd the channel is read on its own thread, which is returned: a retire offer unrefs it, so the channel
 * no longer keeps the process alive, and refs it again on a decline. A stream on the fd could not let go of the loop
 * without being closed (senpi#7770). Where fd 0 is the channel itself the stream stays and null is returned: that
 * kernel always declines an offer.
 */
export function openControlChannel(fd, onLine, onEnd) {
	if (fd === 0) {
		const stream = createReadStream("", { fd });
		createInterface({ input: stream }).on("line", onLine);
		stream.once("end", onEnd);
		stream.once("close", onEnd);
		return null;
	}
	const thread = new Worker(CONTROL_READER, { eval: true, workerData: { fd } });
	let carry = "";
	thread.on("message", (chunk) => {
		if (chunk === null) {
			onEnd();
			return;
		}
		const lines = `${carry}${chunk}`.split("\n");
		carry = lines.pop() ?? "";
		for (const line of lines) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	});
	return thread;
}
