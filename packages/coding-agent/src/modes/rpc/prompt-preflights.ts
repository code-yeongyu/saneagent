import { RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED } from "./rpc-error-types.ts";

/**
 * The `prompt` answer a draining generation gives an input it will not run: one whose preflight outlived the handoff
 * grace (senpi#8061), or one that reached the generation after its grace ended (senpi#8514).
 */
export class PreflightAbandonedError extends Error {
	readonly code = RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED;

	constructor() {
		super(
			"The host handed this session off before the prompt's preflight finished. Nothing was recorded; send it again.",
		);
		this.name = "PreflightAbandonedError";
	}
}

/** One unanswered input preflight; the draining host decides when it is overdue (senpi#8514). */
export interface PromptPreflight {
	/** Cancels the input and answers its client with `PreflightAbandonedError`; a no-op once it answered. */
	abandon(): void;
}

/**
 * The input preflights of one binding that have not been answered yet: what a draining generation still owes its
 * clients before it can park the session (senpi#8061). Abandoning one cancels its prompt signal, so a preflight that
 * resumes later never starts a turn or writes the transcript, and answers the client with `PreflightAbandonedError`.
 */
export class PromptPreflights {
	private readonly open = new Set<PromptPreflight>();

	/** Registers an unanswered preflight; the returned function ends the registration once it answered or settled. */
	track(abandon: (error: PreflightAbandonedError) => void): () => void {
		const preflight: PromptPreflight = {
			abandon: () => {
				if (!this.open.delete(preflight)) return;
				abandon(new PreflightAbandonedError());
			},
		};
		this.open.add(preflight);
		return () => {
			this.open.delete(preflight);
		};
	}

	list(): readonly PromptPreflight[] {
		return [...this.open];
	}
}
