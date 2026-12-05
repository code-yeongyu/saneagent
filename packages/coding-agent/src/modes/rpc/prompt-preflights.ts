import { RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED } from "./rpc-error-types.ts";

/** The `prompt` answer a draining generation gives a preflight still running when the handoff grace ends (senpi#8061). */
export class PreflightAbandonedError extends Error {
	readonly code = RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED;

	constructor() {
		super(
			"The host handed this session off before the prompt's preflight finished. Nothing was recorded; send it again.",
		);
		this.name = "PreflightAbandonedError";
	}
}

/**
 * The input preflights of one binding that have not been answered yet: what a draining generation still owes its
 * clients before it can park the session (senpi#8061). Abandoning one cancels its prompt signal, so a preflight that
 * resumes later never starts a turn or writes the transcript, and answers the client with `PreflightAbandonedError`.
 */
export class PromptPreflights {
	private readonly open = new Set<(error: PreflightAbandonedError) => void>();

	/** Registers an unanswered preflight; the returned function ends the registration once it answered or settled. */
	track(abandon: (error: PreflightAbandonedError) => void): () => void {
		this.open.add(abandon);
		return () => {
			this.open.delete(abandon);
		};
	}

	abandonAll(): void {
		const error = new PreflightAbandonedError();
		for (const abandon of [...this.open]) abandon(error);
		this.open.clear();
	}
}
