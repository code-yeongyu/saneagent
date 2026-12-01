/**
 * Where an ensure's time went (senpi#7818): the start attempt's phases as its controller saw them complete across the
 * supervisor and the host child, and the ensure command's own steps around them. A slow start is otherwise one
 * opaque number, and the files a generation writes are gone once the next start of the same endpoint replaces them.
 */
import type { StartupMark, StartupPhase } from "./host-startup-policy.ts";

/** A step of the ensure command that took at least this long is named on stderr as it finishes. */
export const SLOW_STARTUP_STEP_MS = 1_000;

/** The stderr line for one accepted phase, written as it completes: an ensure its caller ends still said how far it got. */
export const startupMarkLine = (mark: StartupMark): string =>
	`senpi host ensure: startup phase ${mark.phase} done at ${Math.round(mark.atMs)} ms`;

export const startupStepLine = (name: string, ms: number): string => `senpi host ensure: step ${name} took ${ms} ms`;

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

	private readonly write: (line: string) => void;

	/** `write` is told of a step at or over {@link SLOW_STARTUP_STEP_MS} the moment it finishes. */
	constructor(now: () => number = () => performance.now(), write: (line: string) => void = () => {}) {
		this.now = now;
		this.write = write;
	}

	async step<T>(name: string, run: () => Promise<T>): Promise<T> {
		const startedAt = this.now();
		try {
			return await run();
		} finally {
			const ms = Math.round(this.now() - startedAt);
			this.steps[name] = ms;
			if (ms >= SLOW_STARTUP_STEP_MS) this.write(startupStepLine(name, ms));
		}
	}

	get stepsMs(): Readonly<Record<string, number>> {
		return { ...this.steps };
	}
}
