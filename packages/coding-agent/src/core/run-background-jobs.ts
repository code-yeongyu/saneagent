/**
 * The background jobs each turn started (a bash command run with `run_in_background` or one that auto-detached),
 * keyed by the turn id (`turn_epoch`) that was running when the job became background. `interrupt { background:
 * "stop" }` stops the jobs of the turn it interrupted, so nothing that turn left running wakes the session later.
 * A job leaves the registry when it ends on its own (`release`) or once it is stopped.
 */

/**
 * A job the turn started: a background bash session, or an eval cell it detached (senpi#7984). `stop` ends it without
 * waking the session and rejects with the reason it could not. `turnId` names the interrupted turn; a background stop of
 * the whole set (senpi#7862) passes none.
 */
export interface RunBackgroundJob {
	readonly kind: "bash" | "eval_cell";
	readonly id: string;
	readonly description?: string;
	stop(turnId?: string): Promise<void>;
}

export interface StoppedRunBackgroundJob {
	readonly kind: RunBackgroundJob["kind"];
	readonly id: string;
	readonly description?: string;
}

export interface FailedRunBackgroundJob extends StoppedRunBackgroundJob {
	readonly reason: string;
}

/** What `interrupt { background: "stop" }` stopped, and each job it could not stop with the reason. */
export interface RunBackgroundStopOutcome {
	readonly stopped: readonly StoppedRunBackgroundJob[];
	readonly failed: readonly FailedRunBackgroundJob[];
}

function named(job: RunBackgroundJob): StoppedRunBackgroundJob {
	return { kind: job.kind, id: job.id, ...(job.description === undefined ? {} : { description: job.description }) };
}

/** The key of jobs that became background while no turn ran (a detached eval cell's bash, a direct tool call). */
const NO_TURN = "";

/** A recorded job and whether a stop of it is still settling. */
interface StopTarget {
	readonly key: string;
	readonly job: RunBackgroundJob;
	readonly entry: { stopping: boolean };
}

export class RunBackgroundJobs {
	readonly #byTurn = new Map<string, Map<RunBackgroundJob, { stopping: boolean }>>();

	/** Record `job` under `turnId`, or under no turn; the returned release drops it once it ended on its own. */
	register(turnId: string | undefined, job: RunBackgroundJob): () => void {
		const key = turnId ?? NO_TURN;
		let jobs = this.#byTurn.get(key);
		if (jobs === undefined) {
			jobs = new Map();
			this.#byTurn.set(key, jobs);
		}
		if (!jobs.has(job)) jobs.set(job, { stopping: false });
		return () => this.#drop(key, job);
	}

	/** Stops the jobs `turnId` started. */
	async stop(turnId: string): Promise<RunBackgroundStopOutcome> {
		return await this.#stopTargets(this.#targets([turnId]), turnId);
	}

	/**
	 * Stops every recorded job, whichever turn (or none) started it: the session's whole background set. A job named in
	 * `tried` (one the same interrupt already failed to stop) is left for a later stop, so one interrupt tries each job
	 * once and names it once (senpi#6712).
	 */
	async stopAll(tried: readonly StoppedRunBackgroundJob[] = []): Promise<RunBackgroundStopOutcome> {
		const untried = this.#targets([...this.#byTurn.keys()]).filter(
			({ job }) => !tried.some((done) => done.kind === job.kind && done.id === job.id),
		);
		return await this.#stopTargets(untried, undefined);
	}

	/** The recorded jobs under `keys` that no earlier stop is still settling, so no job is signalled twice at once. */
	#targets(keys: readonly string[]): StopTarget[] {
		return keys.flatMap((key) =>
			[...(this.#byTurn.get(key) ?? [])]
				.filter(([, entry]) => !entry.stopping)
				.map(([job, entry]) => ({ key, job, entry })),
		);
	}

	/**
	 * Stops `targets` all at once, so jobs that ignore TERM cost one grace period, not one each; lists keep start order.
	 * A stopped job leaves the registry; a job whose stop failed stays recorded so a later stop can retry it (senpi#6712).
	 */
	async #stopTargets(targets: readonly StopTarget[], turnId: string | undefined): Promise<RunBackgroundStopOutcome> {
		for (const { entry } of targets) entry.stopping = true;
		const results = await Promise.allSettled(targets.map(async ({ job }) => job.stop(turnId)));
		const stopped: StoppedRunBackgroundJob[] = [];
		const failed: FailedRunBackgroundJob[] = [];
		targets.forEach(({ key, job, entry }, index) => {
			const result = results[index];
			if (result?.status === "fulfilled") {
				if (this.#byTurn.get(key)?.get(job) === entry) this.#drop(key, job);
				stopped.push(named(job));
				return;
			}
			entry.stopping = false;
			const error: unknown = result?.reason;
			failed.push({ ...named(job), reason: error instanceof Error ? error.message : String(error) });
		});
		return { stopped, failed };
	}

	#drop(turnId: string, job: RunBackgroundJob): void {
		const jobs = this.#byTurn.get(turnId);
		if (jobs === undefined) return;
		jobs.delete(job);
		if (jobs.size === 0) this.#byTurn.delete(turnId);
	}
}
