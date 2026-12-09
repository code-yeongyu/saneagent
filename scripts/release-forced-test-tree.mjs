/**
 * The stop walk of the release's forced-suite supervisor (senpi#6141), apart from the processes it acts on so the
 * walk itself can be tested against a scripted process table.
 */

/**
 * Stops every process group the step tree reaches and returns what it stopped. A walk repeats until a pass finds
 * nothing new. A process counts as new when its pid was not seen yet or it now sits in a group not yet stopped: a
 * detached child listed between its fork and its setsid shows its parent's group first and its own group after.
 *
 * @param {number} rootPid the step's pid, which leads the step's own process group
 * @param {() => { pid: number, pgid: number }[]} descendants the step's descendants as the process table lists them now
 * @param {(pgid: number) => void} stopGroup stops one process group
 * @returns {{ pids: Set<number>, groups: Set<number> }}
 */
export function stopStepTree(rootPid, descendants, stopGroup) {
	const groups = new Set([rootPid]);
	const pids = new Set([rootPid]);
	stopGroup(rootPid);
	for (let fresh = descendants(); fresh.length > 0; ) {
		for (const row of fresh) {
			pids.add(row.pid);
			if (!groups.has(row.pgid)) {
				groups.add(row.pgid);
				stopGroup(row.pgid);
			}
		}
		fresh = descendants().filter((row) => !pids.has(row.pid) || !groups.has(row.pgid));
	}
	return { pids, groups };
}
