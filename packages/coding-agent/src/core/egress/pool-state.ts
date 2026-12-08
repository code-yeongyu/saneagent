import type {
	CredentialSlotRepository,
	CredentialSlotState,
	StoredSlotRevisions,
} from "../credential-pool/state-store.ts";

/**
 * The credential-pool health that rotation reads and writes (senpi#5835): cooldowns, half-open probe leases and
 * the revisions they are keyed by. On one machine it is the file-backed `CredentialSlotRepository`; a hosted brain
 * supplies its own durable state behind the same calls.
 *
 * Error contract (senpi#5894): pool health is advisory. A write that cannot reach the store for a transient
 * reason (a held lock, an unreachable or overloaded backend) must reject with `CredentialStoreBusyError`;
 * rotation then skips that health write and the request carries on. Any other rejection fails the request.
 */
export interface PoolState {
	listSlots(providerId: string, laneId: string): Promise<Record<string, CredentialSlotState>>;
	/**
	 * Atomic read-modify-write of one slot; `stateVersion` increments on every write, undefined removes the slot.
	 * A transient store outage rejects with `CredentialStoreBusyError` (see the error contract above).
	 */
	mutateSlotState(
		providerId: string,
		laneId: string,
		slotId: string,
		fn: (current: CredentialSlotState | undefined) => Omit<CredentialSlotState, "stateVersion"> | undefined,
	): Promise<CredentialSlotState | undefined>;
	storedSlotRevisions(
		providerId: string,
		slotName: string,
		material: { key?: string; access?: string; refresh?: string },
	): Promise<StoredSlotRevisions>;
	envCredentialRevision(envVarName: string, envValue: string): Promise<string>;
	/** Where this machine's block log goes (senpi#3216); a state without a local file keeps no block log. */
	blockLogPath?(): string;
}

// Compile-time proof that the fused implementation is today's repository, used as is.
const fusedPoolState = (repository: CredentialSlotRepository): PoolState => repository;
void fusedPoolState;
