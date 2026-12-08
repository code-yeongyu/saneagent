// Deferred golden cells (scenarios/fused-equivalence/deferred-goldens.mjs): how the EQ harness treats a listed cell.
//
// A cell is { platform, case, mode }, with mode "rpc" (golden/<platform>/<case>.json) or "tui"
// (golden-tui/<platform>/<case>.json). The verdicts:
//   - golden exists                    -> compare it (a listed cell whose golden exists is STALE and fails the run)
//   - golden missing, cell listed      -> DEFERRED(<owner>, <issue>): never a PASS, never a failure
//   - golden missing, cell not listed  -> missing: the case FAILS
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeIfClean } from "./equivalence-record-guard.mjs";

const EQ_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scenarios", "fused-equivalence");
const MODES = ["rpc", "tui"];
const ISSUE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/;

const cellKey = (entry) => `${entry.platform} ${entry.case} ${entry.mode}`;
const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0;

/** The golden file a cell names, under `root` (the fused-equivalence scenario dir unless a test passes its own). */
export function deferredGoldenPath(entry, root = EQ_DIR) {
	return join(root, entry.mode === "tui" ? "golden-tui" : "golden", entry.platform, `${entry.case}.json`);
}

/** Every problem with the list; empty when each entry is a known cell with an owner, an issue link and a due gate. */
export function validateDeferredList(entries, caseIds) {
	const problems = [];
	const seen = new Set();
	for (const [index, entry] of entries.entries()) {
		const where = `deferred entry #${index} (${cellKey(entry)})`;
		if (!/^[a-z0-9]+-[a-z0-9]+$/.test(entry.platform ?? "")) problems.push(`${where}: platform must be <os>-<arch>`);
		if (!caseIds.includes(entry.case)) problems.push(`${where}: unknown case`);
		if (!MODES.includes(entry.mode)) problems.push(`${where}: mode must be one of ${MODES.join(", ")}`);
		if (!nonEmpty(entry.owner)) problems.push(`${where}: owner is required`);
		if (!ISSUE_URL.test(entry.issue ?? "")) problems.push(`${where}: issue must be a GitHub issue or PR URL`);
		if (!nonEmpty(entry.due)) problems.push(`${where}: due is required`);
		if (seen.has(cellKey(entry))) problems.push(`${where}: duplicate cell`);
		seen.add(cellKey(entry));
	}
	return problems;
}

/** Listed cells whose golden now exists: each one fails the run until its fix PR deletes the entry. */
export function staleDeferredEntries(entries, root = EQ_DIR) {
	return entries.filter((entry) => existsSync(deferredGoldenPath(entry, root)));
}

const deferredLabel = (entry) => `DEFERRED(${entry.owner}, ${entry.issue})`;

/** What a compare run does with one cell: compare its golden, report it DEFERRED, or fail it as missing. */
export function goldenCellVerdict(entries, cell, root = EQ_DIR) {
	if (existsSync(deferredGoldenPath(cell, root))) return { kind: "compare" };
	const entry = entries.find((candidate) => cellKey(candidate) === cellKey(cell));
	return entry ? { kind: "deferred", entry, label: deferredLabel(entry) } : { kind: "missing" };
}

/**
 * `--leave-unrecorded rest`: leave every golden this run did not select, so a single-case re-record stays one flag
 * (senpi#5215). A selected golden the run failed or skipped is still reported.
 */
export const LEAVE_UNSELECTED = "REST";

/**
 * The goldens a record run leaves stale (senpi#5189). Every golden already in the platform dir must be rewritten by the
 * run (`written` on its result) or named in `--leave-unrecorded`; one that was not selected, failed, or was skipped (E29
 * without a gondolin image store) would otherwise keep the old tree's observations next to a baseline.json that claims
 * the new tree. Each returned line fails the run.
 */
export function unrecordedGoldens({ goldenIds, results, leaveUnrecorded = [] }) {
	const byId = new Map(results.map((r) => [r.id, r]));
	const leaveUnselected = leaveUnrecorded.includes(LEAVE_UNSELECTED);
	return goldenIds
		.filter((id) => !byId.get(id)?.written && !leaveUnrecorded.includes(id) && !(leaveUnselected && !byId.has(id)))
		.map((id) => {
			const result = byId.get(id);
			const why = !result ? "not selected" : result.skipped ? `skipped: ${result.skipped}` : "its run failed";
			return `${id}: golden exists but this record run did not rewrite it (${why}); record it or name it in --leave-unrecorded`;
		});
}

/**
 * The end of a record run (senpi#5189): every golden in `dir` the run left unrecorded, and `baseline.json` written only
 * when there is none, since the baseline names the tree the goldens in `dir` were recorded from.
 */
export function finishRecord({ dir, results, leaveUnrecorded, manifest }) {
	const goldenIds = existsSync(dir)
		? readdirSync(dir)
				.filter((name) => /^E\d+\.json$/.test(name))
				.map((name) => name.slice(0, -".json".length))
		: [];
	const unrecorded = unrecordedGoldens({ goldenIds, results, leaveUnrecorded });
	if (unrecorded.length > 0) return unrecorded;
	const refusal = writeIfClean(join(dir, "baseline.json"), `${JSON.stringify(manifest, null, 1)}\n`);
	return refusal ? [refusal] : [];
}

/**
 * The run's summary line and exit code. DEFERRED and SKIPPED (host-capability, senpi#5265) cells are counted on their own
 * and do not fail the run, unless no selected case executed (every one deferred or skipped, senpi#5215); a failed case, a
 * stale deferred entry or a golden a record run left unrecorded does, and so does a run with nothing selected. A golden
 * left unrecorded because its own case failed is that one failure, counted once.
 */
export function summarizeRun(results, staleEntries, mode, unrecorded = []) {
	const passed = results.filter((r) => r.pass).length;
	const deferred = results.filter((r) => r.deferred).length;
	const skipped = results.filter((r) => r.skipped).length;
	const failedIds = new Set(results.filter((r) => !r.pass && !r.deferred && !r.skipped).map((r) => r.id));
	const unrecordedElsewhere = unrecorded.filter((line) => !failedIds.has(line.split(":")[0]));
	const failed = results.length - passed - deferred - skipped + staleEntries.length + unrecordedElsewhere.length;
	const executed = results.length - deferred - skipped;
	return {
		line: `fused-equivalence-qa ${mode}: ${passed}/${results.length} passed, ${deferred} deferred, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`,
		exitCode: failed === 0 && executed > 0 ? 0 : 1,
	};
}
