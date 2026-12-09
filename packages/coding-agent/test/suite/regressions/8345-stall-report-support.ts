/**
 * senpi#8453: the failure report of a process that should have exited - what it and the processes around it were doing,
 * and the logs it left. Bounded and failure-proof, so it can sit in an assertion message without replacing the failure.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Where `stallReport` gets its evidence; tests inject failing or stalled sources. */
export interface StallSources {
	/** Runs a command to completion and resolves with its stdout; kills it once `timeoutMs` passes. */
	run(command: string, args: readonly string[], timeoutMs: number): Promise<string>;
	readdir(dir: string): Promise<string[]>;
	readFile(path: string): Promise<string>;
}

export interface StallTarget {
	readonly pid: number;
	/** A process whose command line names this path (the scratch root) is related to the stall. */
	readonly root: string;
	/** The endpoint's daemon dir, whose `*.log` files the report tails. */
	readonly logDir: string;
}

/**
 * The default `StallSources.run`: an async child the OS kills (SIGKILL) at `timeoutMs`, so a hung `ps` neither blocks
 * the event loop nor outlives the report. A spawn error, a nonzero exit, a kill and an empty stdout all reject.
 */
export function runBounded(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			args,
			{ encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
			(error, stdout) => {
				if (error) reject(error);
				else if (!stdout) reject(new Error(`${command} printed nothing`));
				else resolve(stdout);
			},
		);
	});
}

const defaultStallSources: StallSources = {
	run: runBounded,
	readdir: (dir) => readdir(dir),
	readFile: (path) => readFile(path, "utf8"),
};

/** The whole report, process listing and logs alike, settles within this budget. */
const STALL_REPORT_BUDGET_MS = 5_000;
/** At most this many logs are tailed; the rest are named as skipped. */
const STALL_REPORT_MAX_LOGS = 16;

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: string };

function describeFailure(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { code, signal, killed } = error as NodeJS.ErrnoException & { signal?: string; killed?: boolean };
	const details = [code === undefined ? "" : `code ${code}`, signal ? `signal ${signal}` : "", killed ? "killed" : ""];
	return [error.message.trim(), ...details].filter(Boolean).join("; ");
}

/** Settles with the work's value, its failure (thrown or rejected), or a timeout once `expired` fires; never rejects. */
function settleBy<T>(work: () => Promise<T>, expired: Promise<void>, budgetMs: number): Promise<Outcome<T>> {
	let started: Promise<T>;
	try {
		started = work();
	} catch (error) {
		return Promise.resolve({ ok: false, failure: describeFailure(error) });
	}
	return Promise.race([
		started.then(
			(value): Outcome<T> => ({ ok: true, value }),
			(error: unknown): Outcome<T> => ({ ok: false, failure: describeFailure(error) }),
		),
		expired.then((): Outcome<T> => ({ ok: false, failure: `timed out after ${budgetMs} ms` })),
	]);
}

async function processSection(target: StallTarget, sources: StallSources, expired: Promise<void>, budgetMs: number) {
	const listed = await settleBy(
		() => sources.run("ps", ["-eo", "pid,ppid,stat,etimes,wchan:32,args"], budgetMs),
		expired,
		budgetMs,
	);
	if (!listed.ok) return ["--- processes", `(ps failed: ${listed.failure})`];
	const [header = "", ...rows] = listed.value.split("\n");
	const related = rows.filter((row) => {
		const [pid, ppid] = row.trim().split(/\s+/).map(Number);
		return pid === target.pid || ppid === target.pid || row.includes(target.root);
	});
	return ["--- processes", header, ...related];
}

async function logSections(target: StallTarget, sources: StallSources, expired: Promise<void>, budgetMs: number) {
	const listed = await settleBy(() => sources.readdir(target.logDir), expired, budgetMs);
	if (!listed.ok) return [`--- logs\n(listing ${target.logDir} failed: ${listed.failure})`];
	const names = listed.value.filter((name) => name.endsWith(".log")).sort();
	const tailed = await Promise.all(
		names.slice(0, STALL_REPORT_MAX_LOGS).map(async (name) => {
			const read = await settleBy(() => sources.readFile(join(target.logDir, name)), expired, budgetMs);
			return `--- ${name}\n${read.ok ? read.value.slice(-8_000) : `(read failed: ${read.failure})`}`;
		}),
	);
	const skipped = names.slice(STALL_REPORT_MAX_LOGS);
	return skipped.length === 0
		? tailed
		: [...tailed, `--- ${skipped.length} more logs not read: ${skipped.join(", ")}`];
}

/**
 * senpi#8453: what a process that never exited was doing, for a failure message - the processes under it and the
 * scratch, and the endpoint's logs. Never throws, and settles within `budgetMs`: a source that fails or stalls becomes
 * a line of fallback text while the sources that completed keep their sections, so the caller's assertion still runs.
 */
export async function stallReport(
	target: StallTarget,
	sources: StallSources = defaultStallSources,
	budgetMs = STALL_REPORT_BUDGET_MS,
): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, budgetMs);
	});
	try {
		const [processes, logs] = await Promise.all([
			processSection(target, sources, expired, budgetMs),
			logSections(target, sources, expired, budgetMs),
		]);
		return [`predecessor supervisor ${target.pid} still alive`, ...processes, ...logs].join("\n");
	} finally {
		clearTimeout(timer);
	}
}
