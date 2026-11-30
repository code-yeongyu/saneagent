/**
 * Where an ensure's time went (senpi#7818): the start attempt's phases as its controller saw them complete across the
 * supervisor and the host child, and the ensure command's own steps around them. A slow start is otherwise one
 * opaque number, and the files a generation writes are gone once the next start of the same endpoint replaces them.
 */
import type { StartupMark, StartupPhase } from "./host-startup-policy.ts";

/** A phase or step that took at least this long is named on stderr as well as in the JSON answer. */
export const SLOW_STARTUP_STEP_MS = 1_000;

export interface StartupPhaseSpan {
	readonly phase: StartupPhase;
	/** When the phase completed, in ms after the spawn. */
	readonly at_ms: number;
	/** How long the phase took: from the previous phase's completion (or the spawn) to its own. */
	readonly took_ms: number;
}

export function startupPhaseSpans(timeline: readonly StartupMark[]): readonly StartupPhaseSpan[] {
	let previous = 0;
	return timeline.map(({ phase, atMs }) => {
		const span = { phase, at_ms: Math.round(atMs), took_ms: Math.round(atMs - previous) };
		previous = atMs;
		return span;
	});
}

export class StepTimer {
	private readonly steps: Record<string, number> = {};
	private readonly now: () => number;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	async step<T>(name: string, run: () => Promise<T>): Promise<T> {
		const startedAt = this.now();
		try {
			return await run();
		} finally {
			this.steps[name] = Math.round(this.now() - startedAt);
		}
	}

	get stepsMs(): Readonly<Record<string, number>> {
		return { ...this.steps };
	}
}

export function slowStartupLines(
	stepsMs: Readonly<Record<string, number>>,
	phases: readonly StartupPhaseSpan[],
	thresholdMs = SLOW_STARTUP_STEP_MS,
): readonly string[] {
	return [
		...Object.entries(stepsMs)
			.filter(([, ms]) => ms >= thresholdMs)
			.map(([name, ms]) => `senpi host ensure: step ${name} took ${ms} ms`),
		...phases
			.filter((span) => span.took_ms >= thresholdMs)
			.map(
				(span) =>
					`senpi host ensure: startup phase ${span.phase} took ${span.took_ms} ms (done at ${span.at_ms} ms)`,
			),
	];
}
