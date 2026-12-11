/**
 * A person's input reported before its sender can no longer cancel it (an RPC preflight a draining host may abandon,
 * senpi#8514). It settles once: `kept` when the input was accepted or ended on its own, or not kept when it was cancelled
 * before acceptance and must leave no trace.
 */
export interface PendingHumanInput {
	onSettled(listener: (kept: boolean) => void): void;
}

export class HumanInputOutcome implements PendingHumanInput {
	private kept: boolean | undefined;
	private readonly listeners: Array<(kept: boolean) => void> = [];

	onSettled(listener: (kept: boolean) => void): void {
		if (this.kept === undefined) this.listeners.push(listener);
		else listener(this.kept);
	}

	settle(kept: boolean): void {
		if (this.kept !== undefined) return;
		this.kept = kept;
		for (const listener of this.listeners.splice(0)) listener(kept);
	}
}
