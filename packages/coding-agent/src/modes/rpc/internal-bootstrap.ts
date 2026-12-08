// Calls go through the module object: Bun does not re-bind named built-in imports after the first link,
// so an OS failure injected with syncBuiltinESMExports reaches this read path only by property access.
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { INTERNAL_KEY_FD_ENV } from "./host-identity-env.ts";

const INTERNAL_KEY_DEADLINE_MS = 2000;
// Runs on its own thread: a launcher that keeps the key descriptor open without sending the key leaves the main thread
// blocked in read(2) (child stdio is a blocking socketpair and neither runtime can make it non-blocking), so only another
// thread can enforce the bound. Its script reports readiness before waiting for release or the deadline.
const KEY_DEADLINE_WORKER = `const { workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
Atomics.store(state, 1, 1);
Atomics.notify(state, 1);
if (Atomics.wait(state, 0, 0, workerData.ms) === "timed-out") {
	require("node:fs").writeSync(2, "senpi rpc host: internal_key_unavailable: no key within " + workerData.ms + "ms\\n");
	process.kill(process.pid, "SIGKILL");
}`;

const KEY_DEADLINE_WORKER_START_MS = 5000;

// Slot 0: the main thread released the worker. Slot 1: the worker script reported readiness.
interface KeyDeadline {
	/** Waits, bounded, for script readiness; refuses an unconfirmed state before the key is read. */
	parked(): void;
	/** Lets the worker go once the key descriptor is closed. */
	release(): void;
}

function armKeyDeadline(): KeyDeadline {
	const state = new Int32Array(new SharedArrayBuffer(8));
	new Worker(KEY_DEADLINE_WORKER, {
		eval: true,
		workerData: { state: state.buffer, ms: INTERNAL_KEY_DEADLINE_MS },
	}).unref();
	return {
		parked: () => {
			Atomics.wait(state, 1, 0, KEY_DEADLINE_WORKER_START_MS);
			// The flag is authoritative, including when it becomes ready as the bounded wait times out.
			if (Atomics.load(state, 1) !== 1) throw new Error("internal_key_unavailable: deadline worker not ready");
		},
		release: () => {
			Atomics.store(state, 0, 1);
			Atomics.notify(state, 0);
		},
	};
}
export interface InternalHostBootstrap {
	readonly key: Buffer;
	readonly lifetimeFd?: number;
}

/** The descriptor the supervisor named for the key: an inherited non-stdio fd, never 0, 1 or 2. */
function keyDescriptor(named: string): number {
	const fd = Number(named);
	if (!Number.isInteger(fd) || fd < 3) throw new Error("internal_key_unavailable: invalid key descriptor");
	return fd;
}

function bootstrap(): InternalHostBootstrap | undefined {
	const named = process.env[INTERNAL_KEY_FD_ENV];
	if (process.platform === "win32" || named === undefined) return undefined;
	// Launchers forward the descriptor; only the engine consumes it. Descendants must never bootstrap again.
	delete process.env[INTERNAL_KEY_FD_ENV];
	const fd = keyDescriptor(named);
	const key = Buffer.alloc(32);
	const deadline = Date.now() + INTERNAL_KEY_DEADLINE_MS;
	const keyWorker = armKeyDeadline();
	// senpi#4853: the read below blocks with no bound of its own; only a running deadline Worker bounds it, so its
	// readiness is required before the read, not after it.
	keyWorker.parked();
	const pause = new Int32Array(new SharedArrayBuffer(4));
	let offset = 0;
	let lifetimeFd: number | undefined;
	let failure: unknown;
	try {
		while (offset < key.length) {
			if (Date.now() >= deadline) throw new Error("internal_key_unavailable");
			try {
				const n = fs.readSync(fd, key, offset, key.length - offset, null);
				if (n === 0) throw new Error("internal_key_unavailable");
				offset += n;
			} catch (cause) {
				if (cause instanceof Error && "code" in cause && cause.code === "EAGAIN") {
					Atomics.wait(pause, 0, 0, 5);
					continue;
				}
				throw new Error("internal_key_unavailable", { cause });
			}
		}
		try {
			// close-on-exec: no descendant inherits this lifetime fd.
			lifetimeFd = fs.openSync(`/dev/fd/${fd}`, "r");
		} catch {
			// A Linux socketpair returns ENXIO. Every reopen failure has the same safe fallback.
			process.stderr.write("senpi rpc host: key pipe lifetime reopen unavailable; using supervisor identity poll\n");
		}
	} catch (cause) {
		failure = cause;
	}
	// Runs on success and failure alike, so no descendant inherits the key pipe. The key never travels on fd 0, which this
	// process never closes or replaces: nothing has to win a descriptor back, so an open on another thread can only take
	// this number after the close, which is harmless (senpi#4839).
	try {
		fs.closeSync(fd);
	} catch (cause) {
		failure ??= new Error("internal_key_unavailable", { cause });
	}
	keyWorker.release();
	if (failure !== undefined) throw failure;
	return { key, ...(lifetimeFd === undefined ? {} : { lifetimeFd }) };
}

// Imported before the CLI graph can spawn a descendant that would inherit the key descriptor.
const internalHostBootstrap = bootstrap();
export function getInternalHostBootstrap(): InternalHostBootstrap | undefined {
	return internalHostBootstrap;
}
