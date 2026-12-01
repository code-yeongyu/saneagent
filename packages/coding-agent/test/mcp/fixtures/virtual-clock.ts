import { existsSync, readFileSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { vi } from "vitest";

/** Resolves once `path` exists and its text satisfies `accept`; driven by the filesystem, never by timers. */
export function whenFile(path: string, accept: (text: string) => boolean = () => true): Promise<void> {
	const ready = () => existsSync(path) && accept(readFileSync(path, "utf8"));
	return new Promise((resolve) => {
		const watcher = watch(dirname(path), (_event, name) => {
			if (name !== basename(path) || !ready()) return;
			watcher.close();
			resolve();
		});
		if (!ready()) return;
		watcher.close();
		resolve();
	});
}

/**
 * Drives fake timers while real I/O (subprocess exits, HTTP responses) decides when the awaited step happens.
 * Each step advances the virtual clock and yields real event-loop turns. The bound is real time, never
 * virtual time: under load one real round trip can span any number of virtual steps.
 */
export async function driveVirtualClockUntil(
	settled: Promise<unknown>,
	{ stepMs = 100, realTimeoutMs = 30_000 }: { stepMs?: number; realTimeoutMs?: number } = {},
): Promise<void> {
	let done = false;
	const finish = () => {
		done = true;
	};
	settled.then(finish, finish);
	const deadline = performance.now() + realTimeoutMs;
	while (!done) {
		if (performance.now() > deadline) throw new Error(`awaited step did not happen within ${realTimeoutMs} ms`);
		await vi.advanceTimersByTimeAsync(stepMs);
		for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
	}
}
