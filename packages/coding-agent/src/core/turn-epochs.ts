/**
 * The turn numbers a session issues (`turn_epoch`, the turn id peers name; oh-my-openagent#15871).
 *
 * A run takes the next number when it begins. A gateway that promised a queued follow-up its own turn id reserves that
 * number ahead of time (`reserveThrough`) and later starts the follow-up at exactly that number (`startAt`); every other
 * run skips the reserved numbers, so a reserved id is never issued to anyone else. A restarted engine is told the
 * highest number its session already issued (`restore`), so ids are never issued twice across restarts.
 */
export class TurnEpochs {
	private currentValue = 0;
	private highWater = 0;
	private reservedThrough = 0;
	private explicitStart: number | undefined;
	private begunValue = 0;

	/** The latest run's number; `0` before the first. */
	get current(): number {
		return this.currentValue;
	}

	/** How many runs began in this process: a change says a run began, whatever number it took. */
	get begun(): number {
		return this.begunValue;
	}

	get next(): number {
		return this.explicitStart ?? Math.max(this.highWater, this.reservedThrough) + 1;
	}

	/** The next run begins at `epoch`, a number reserved for it. */
	startAt(epoch: number): void {
		this.explicitStart = epoch;
	}

	begin(): void {
		const epoch = this.next;
		this.explicitStart = undefined;
		this.currentValue = epoch;
		this.highWater = Math.max(this.highWater, epoch);
		this.begunValue += 1;
	}

	/** Numbers up to `epoch` are promised to queued follow-ups: no other run takes them. */
	reserveThrough(epoch: number): void {
		this.reservedThrough = Math.max(this.reservedThrough, epoch);
	}

	/** The session already issued numbers up to `epoch` before this engine started. */
	restore(epoch: number): void {
		this.highWater = Math.max(this.highWater, epoch);
		this.currentValue = Math.max(this.currentValue, epoch);
	}
}

/** A turn number from a caller: a positive safe integer, or a `TypeError` naming what was passed. */
export function turnEpochArgument(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new TypeError(`${name} must be a positive integer turn number, got ${String(value)}`);
	return value;
}
