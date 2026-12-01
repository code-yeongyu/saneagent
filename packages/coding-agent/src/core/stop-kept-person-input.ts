/**
 * A person's Stop that keeps the person's own queued input (senpi#7983): the Stop pauses automatic work as every Stop
 * does, but the input a person queued behind the stopped run runs next, in arrival order, once that run ended and the
 * caller released it (after its background stop). Input from any other origin stays queued and held. Input that
 * arrives between the run's end and the kept run waits behind the kept input, never ahead of it.
 */
import type { QueuedInput } from "./agent-session.ts";

export interface StopKeptPersonInputHost {
	/** Whether a run is running or retrying: only a Stop that ends one keeps input for the next turn. */
	runEnding(): boolean;
	/** The person's queued inputs, in arrival order. */
	personQueued(): readonly QueuedInput[];
	/** Holds new input admission back until the kept run started; returns the release. */
	holdAdmission(): () => void;
	/** Takes every other queued input out of the native queue; the returned function puts it back. */
	parkOtherQueued(): () => void;
	runQueue(): void;
	waitForIdle(): Promise<void>;
}

export interface KeptPersonInput {
	readonly clientMessageIds: readonly string[];
	/** The caller's own Stop work is done: the kept input runs once the stopped run has ended. */
	release(): void;
}

interface Pending {
	ended: boolean;
	released: boolean;
	endAdmission?: () => void;
}

const NOTHING_KEPT: KeptPersonInput = { clientMessageIds: [], release: () => {} };

export class StopKeptPersonInput {
	private pending: Pending | undefined;
	private readonly host: StopKeptPersonInputHost;

	constructor(host: StopKeptPersonInputHost) {
		this.host = host;
	}

	/** Called just before the Stop's abort; the answer names the kept inputs. */
	keep(): KeptPersonInput {
		const kept = this.host.runEnding() ? this.host.personQueued() : [];
		if (kept.length === 0) return NOTHING_KEPT;
		const pending: Pending = { ended: false, released: false };
		this.pending = pending;
		return {
			clientMessageIds: kept.flatMap((input) =>
				input.clientMessageId === undefined ? [] : [input.clientMessageId],
			),
			release: () => {
				pending.released = true;
				this.start(pending);
			},
		};
	}

	/** The stopped run reached idle: input arriving from now on waits behind the kept input. */
	runEnded(): void {
		const pending = this.pending;
		if (pending === undefined || pending.ended) return;
		pending.ended = true;
		pending.endAdmission = this.host.holdAdmission();
		this.start(pending);
	}

	private start(pending: Pending): void {
		if (this.pending !== pending || !pending.ended || !pending.released) return;
		this.pending = undefined;
		try {
			if (this.host.personQueued().length === 0) return;
			const restore = this.host.parkOtherQueued();
			this.host.runQueue();
			void this.host.waitForIdle().then(restore, restore);
		} finally {
			pending.endAdmission?.();
		}
	}
}
