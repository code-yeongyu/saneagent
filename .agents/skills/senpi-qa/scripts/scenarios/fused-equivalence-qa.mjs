#!/usr/bin/env node
// EQ harness (plan P0-05b, §6.2-§6.4): drive the real CLI through each fused-equivalence case, collect O1-O8,
// normalize, and compare against the B0 goldens (`--compare`) or write them (`--record`). The pipeline witness is read
// separately and asserted on its own; it is never part of the equality.
//
//   node .agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs --compare \
//     --placement fused [--cases E01,E02] [--surface rpc] [--repeat N] [--child node|binary:<path>] --evidence <slug>
// The console previews mismatches. For full values and rows, read results[].diffs and results[].repeatDiffs
// in the evidence directory's receipt.json (`--evidence eq-ci` in CI).
//
// `--surface tui` (EQ.tui, plan P0-05c) runs the cases that list O8 through the real interactive TUI instead
// (lib/equivalence-tui-cases.mjs) and compares their TUI captures against `golden-tui/<platform>`.
//
// The CLI child runs on Bun unless `--child` says otherwise (lib/common.mjs). Exit code 0 only when every selected
// case matches its golden on every declared observable and every tool call it made is witnessed `prepared`, except a cell listed in
// fused-equivalence/deferred-goldens.mjs whose golden is missing: it is reported DEFERRED(<owner>, <issue>), never PASS,
// and does not fail the run. A listed cell whose golden exists fails the run (lib/equivalence-deferred.mjs).
// A `--record` run fails when a golden already on disk was not rewritten (not selected, failed, or skipped, e.g. E29
// without a gondolin image store) unless `--leave-unrecorded <ids>` names it: a partial re-record is said out loud
// (senpi#5189).
//
// Before anything else it removes every inherited OMO_*, SENPI_* and PI_* variable from its own environment and names
// them on stderr (`eq-env-guard scrubbed=...`, lib/equivalence-env-guard.mjs): an agent shell's variables reached the
// CLI children and produced false diffs, so no caller has to clean the environment by hand.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "../../scenarios/fused-equivalence/cases/index.mjs";
import { deferredGoldens } from "../../scenarios/fused-equivalence/deferred-goldens.mjs";
import { startCaseRun } from "../../scenarios/fused-equivalence/cases/support/case-run.mjs";
import { baselineManifest, goldenDir, observe } from "../../scenarios/fused-equivalence/cases/support/observe.mjs";
import { ownTsxCache } from "../../scenarios/fused-equivalence/cases/support/tsx-cache.mjs";
import { readWitness, witnessOk } from "../../scenarios/fused-equivalence/cases/support/witness.mjs";
import { goldenPlatform } from "../../scenarios/fused-equivalence/cases/support/host.mjs";
import { goldenLeaks, recordHostProblems, writeIfClean } from "../lib/equivalence-record-guard.mjs";
import { childRuntime, evidenceDir, guardRealAuth, installCleanupHooks, repoRoot } from "../lib/common.mjs";
import {
	finishRecord,
	goldenCellVerdict,
	staleDeferredEntries,
	summarizeRun,
	validateDeferredList,
} from "../lib/equivalence-deferred.mjs";
import { diffNormalized } from "../lib/equivalence-normalize.mjs";
import { summarizeDiffs } from "../lib/equivalence-diff-summary.mjs";
import { scrubInheritedAgentEnv } from "../lib/equivalence-env-guard.mjs";
import { tuiCaptureHash, tuiGoldenDir } from "../lib/equivalence-tui-capture.mjs";
import { diffTuiObservations, tuiVerdictLine } from "../lib/equivalence-tui-compare.mjs";
import { runTuiCase, TUI_CASE_IDS } from "../lib/equivalence-tui-cases.mjs";

/** Placements and surfaces whose producers come later in the plan; asking for them is an error, never a PASS. */
const DEFERRED = {
	placement: { "split-local": "S27a", "split-remote": "DM1", hosted: "V4" },
	surface: { desktop: "P0-07b" },
};

function parseArgs(argv) {
	const value = (flag) => {
		const index = argv.indexOf(flag);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const mode = argv.includes("--record") ? "record" : argv.includes("--compare") ? "compare" : undefined;
	if (!mode) throw new Error("pass --compare or --record");
	const placement = value("--placement") ?? "fused";
	const surface = value("--surface") ?? "rpc";
	for (const [kind, requested] of [
		["placement", placement],
		["surface", surface],
	]) {
		const owner = DEFERRED[kind][requested];
		if (owner) throw new Error(`--${kind} ${requested} is DEFERRED(${owner}): its producer has not landed`);
	}
	if (placement !== "fused") throw new Error(`unknown --placement ${placement}`);
	if (surface !== "rpc" && surface !== "headless" && surface !== "tui")
		throw new Error(`unknown --surface ${surface}`);
	if (value("--pipeline") !== undefined)
		throw new Error("--pipeline was removed (S36): the loop has one pipeline, and EQ reads its receipts from the witness sink");
	const selected = value("--cases")
		?.split(",")
		.map((id) => id.trim().toUpperCase());
	const unknown = (selected ?? []).filter((id) => !cases.some((c) => c.id === id));
	if (unknown.length) throw new Error(`unknown case(s): ${unknown.join(", ")}`);
	const noTui = surface === "tui" ? (selected ?? []).filter((id) => !TUI_CASE_IDS.includes(id)) : [];
	if (noTui.length)
		throw new Error(`no TUI drive for case(s): ${noTui.join(", ")} (EQ.tui: ${TUI_CASE_IDS.join(", ")})`);
	const repeat = Number.parseInt(value("--repeat") ?? "1", 10);
	if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat must be a positive integer");
	const leaveUnrecorded = (value("--leave-unrecorded") ?? "")
		.split(",")
		.map((id) => id.trim().toUpperCase())
		.filter(Boolean);
	if (leaveUnrecorded.length && mode !== "record") throw new Error("--leave-unrecorded applies only to --record");
	return { mode, placement, surface, selected, repeat, leaveUnrecorded, evidence: value("--evidence") };
}

async function runCase(testCase, { surface }) {
	// Each run's receipts go to its own file through the session's witness sink (S18b part 3), never into its entries.
	const witnessDir = mkdtempSync(join(tmpdir(), "eq-witness-"));
	try {
		return await runCaseWithWitness(testCase, { surface }, join(witnessDir, "witness.jsonl"));
	} finally {
		rmSync(witnessDir, { recursive: true, force: true });
	}
}

async function runCaseWithWitness(testCase, { surface }, witnessFile) {
	const env = { SENPI_EXECUTION_PIPELINE_WITNESS: witnessFile };
	if (surface === "tui") {
		const { observations, sessionFile } = await runTuiCase(testCase, env);
		return { observations, witness: readWitness(witnessFile, [sessionFile]) };
	}
	const spec = typeof testCase.spec === "function" ? testCase.spec() : testCase.spec;
	const run = await startCaseRun({ ...spec, label: testCase.id.toLowerCase(), env: { ...spec.env, ...env } });
	try {
		await testCase.drive(run);
		const observables =
			surface === "headless"
				? testCase.observables.filter((id) => id === "O7" || id === "O8")
				: testCase.observables;
		return {
			observations: observe(run, observables),
			witness: readWitness(witnessFile, [run.sessionFile, ...(run.peerSessionFiles ?? [])]),
		};
	} finally {
		await run.stop();
		run.box.cleanup();
	}
}

async function main() {
	scrubInheritedAgentEnv();
	installCleanupHooks();
	const options = parseArgs(process.argv.slice(2));
	const guard = guardRealAuth();
	const tui = options.surface === "tui";
	const selected = cases.filter((c) =>
		options.selected ? options.selected.includes(c.id) : !tui || TUI_CASE_IDS.includes(c.id),
	);
	const dir = tui ? tuiGoldenDir(goldenPlatform()) : goldenDir();
	const command = `node .agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs ${process.argv.slice(2).join(" ")}`;
	// Read before any golden is written: the manifest names the tree the goldens were recorded from, so a record run's own
	// output must not mark that tree dirty.
	const manifest = baselineManifest({ repo: repoRoot(), childRuntime: childRuntime().label, command });
	const hostProblems =
		options.mode === "record"
			? [
					...recordHostProblems({ temp: tmpdir(), home: homedir() }),
					...goldenLeaks(JSON.stringify(manifest), homedir()).map(
						(l) => `the baseline manifest would carry ${l.marker} x${l.count} (command or child runtime path)`,
					),
				]
			: [];
	if (hostProblems.length) throw new Error(`refusing to record on this host:\n${hostProblems.join("\n")}`);
	const problems = validateDeferredList(
		deferredGoldens,
		cases.map((c) => c.id),
	);
	if (problems.length) throw new Error(`deferred-goldens.mjs is invalid:\n${problems.join("\n")}`);
	const stale = options.mode === "compare" ? staleDeferredEntries(deferredGoldens) : [];
	for (const entry of stale)
		process.stdout.write(
			`[FAIL] deferred ${entry.platform} ${entry.case} ${entry.mode}: its golden exists - remove the deferred entry (${entry.issue})\n`,
		);
	const cell = { platform: goldenPlatform(), mode: tui ? "tui" : "rpc" };
	const results = [];
	for (const testCase of selected) {
		const skipped = testCase.skip?.();
		if (skipped) {
			results.push({ id: testCase.id, title: testCase.title, pass: false, skipped });
			process.stdout.write(`[SKIPPED] ${testCase.id} ${testCase.title} - SKIPPED(${skipped})\n`);
			continue;
		}
		const verdict =
			options.mode === "compare" ? goldenCellVerdict(deferredGoldens, { ...cell, case: testCase.id }) : undefined;
		if (verdict?.kind === "deferred") {
			const { owner, issue, due } = verdict.entry;
			results.push({ id: testCase.id, title: testCase.title, pass: false, deferred: { owner, issue, due } });
			process.stdout.write(`[DEFERRED] ${testCase.id} ${testCase.title} - ${verdict.label}, due ${due}\n`);
			continue;
		}
		const runs = [];
		let error;
		try {
			for (let index = 0; index < options.repeat; index++) runs.push(await runCase(testCase, options));
		} catch (caught) {
			error = caught instanceof Error ? (caught.stack ?? caught.message) : String(caught);
		}
		const goldenPath = join(dir, `${testCase.id}.json`);
		const result = {
			id: testCase.id,
			title: testCase.title,
			observables: testCase.observables,
			error,
			runs: runs.length,
		};
		if (!error) {
			const first = runs[0].observations;
			result.repeatDiffs = runs.slice(1).flatMap((other) => diffNormalized(first, other.observations));
			result.witness = runs[0].witness;
			result.witnessOk = runs.every((r) => witnessOk(r.witness));
			if (options.mode === "record") {
				// A golden is written only from runs that agreed with each other: a nondeterministic case is a FAIL, never a golden.
				// A golden that carries host-private text (a project-rules block, a real home path) is never written.
				const serialized = `${JSON.stringify({ id: testCase.id, title: testCase.title, observations: first }, null, 1)}\n`;
				if (result.repeatDiffs.length === 0) {
					mkdirSync(dir, { recursive: true });
					error = writeIfClean(goldenPath, serialized);
					result.written = !error;
				}
				result.error = error;
				result.diffs = [];
			} else {
				const golden = existsSync(goldenPath)
					? JSON.parse(readFileSync(goldenPath, "utf8")).observations
					: undefined;
				result.diffs = golden
					? (tui ? diffTuiObservations : diffNormalized)(golden, first)
					: [{ path: "$", golden: "<missing golden>", actual: "<observed>" }];
			}
			result.observed = first;
		}
		result.pass = !error && result.witnessOk && result.repeatDiffs.length === 0 && result.diffs.length === 0;
		process.stdout.write(
			`[${result.pass ? "PASS" : "FAIL"}] ${testCase.id} ${testCase.title}${error ? ` - ${error.split("\n")[0]}` : ""}\n`,
		);
		for (const line of summarizeDiffs([...(result.diffs ?? []), ...(result.repeatDiffs ?? [])]))
			process.stdout.write(`${line}\n`);
		if (result.witnessOk === false)
			process.stdout.write(
				`    witness.pipeline=${result.witness.pipeline} expected=prepared\n`,
			);
		results.push(result);
	}
	guard.assertUnchanged();
	if (tui) manifest.hashes.tuiCapture = tuiCaptureHash();
	const unrecorded =
		options.mode === "record"
			? finishRecord({ dir, results, leaveUnrecorded: options.leaveUnrecorded, manifest })
			: [];
	for (const line of unrecorded) process.stdout.write(`[FAIL] unrecorded golden ${line}\n`);
	const summary = summarizeRun(results, stale, options.mode, unrecorded);
	process.stdout.write(`\n${summary.line} (child_runtime=${manifest.runtimes.child})\n`);
	const verdict = tui && options.mode === "compare" ? tuiVerdictLine(cell.platform, results, stale.length) : undefined;
	if (verdict) process.stdout.write(`${verdict}\n`);
	if (options.evidence) {
		const out = evidenceDir(options.evidence);
		const receipt = {
			command,
			child_runtime: manifest.runtimes.child,
			manifest,
			options,
			staleDeferred: stale,
			unrecorded,
			results: results.map(({ observed, ...rest }) => rest),
		};
		writeFileSync(join(out, "receipt.json"), `${JSON.stringify(receipt, null, 1)}\n`);
		for (const r of results)
			if (r.observed) writeFileSync(join(out, `${r.id}.observed.json`), `${JSON.stringify(r.observed, null, 1)}\n`);
		process.stdout.write(`evidence: ${out}\n`);
	}
	process.exitCode = summary.exitCode;
}

const releaseTsxCache = ownTsxCache();
main()
	.catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exitCode = 2;
	})
	.finally(releaseTsxCache);
