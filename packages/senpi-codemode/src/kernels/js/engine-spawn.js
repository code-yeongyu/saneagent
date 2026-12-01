// senpi#2881: the process-table reads that retire a cell's tree are the engine's own subprocesses, not the cell's.
// Spawned through the cell-capturing Bun.spawn while the cell is still active, they used to be recorded as its children,
// so the stop's own release killed them mid-read: both kill legs then saw an empty table and the cell's forked
// grandchild escaped. A spawn started inside `spawnAsEngine` is never tracked, judged, or refused as a cell's.

let engineDepth = 0;

/** True while the engine itself is starting a subprocess (the call is synchronous, so a depth counter suffices). */
export function isEngineSpawn() {
	return engineDepth > 0;
}

export function spawnAsEngine(spawn) {
	engineDepth += 1;
	try {
		return spawn();
	} finally {
		engineDepth -= 1;
	}
}
