import type { AdmissionLine } from "../durable/store-admission.ts";
import type { DurableStore, StoreValue } from "../durable/store.ts";
import type { EpochRefusal, RemoteHandMessage, RemoteInvoke, RemoteRefused } from "./remote-protocol.ts";

/** A raise moves a scope's floor by at most one epoch, counted from 0 (relay design 4.4, SP6 `EPOCH_FLOOR_MAX_STEP`). */
export const EPOCH_FLOOR_MAX_STEP = 1;
/** The hand-store documents holding each scope's floor: this prefix, then the scope ID. */
export const EPOCH_FLOOR_PREFIX = "hand.epoch-floor:";
/** The sender a self link (fused, split-local) presents to the fence; a peer link presents its authenticated peer. */
export const HAND_SELF_SENDER = "self";

export type FloorRaise =
	| { readonly kind: "acked"; readonly floor: number }
	| { readonly kind: "refused"; readonly reason: Exclude<EpochRefusal, "epoch_unsupported"> };

export interface HandEpochFence {
	/** Settles once the floors persisted by an earlier process are in force; nothing is admitted before. */
	readonly ready: Promise<void>;
	/** Raises `scope`'s floor to `epoch` for `sender`, or says why not; a raise below the floor answers the floor. */
	raise(scope: string, epoch: number, sender: string): Promise<FloorRaise>;
	/**
	 * Whether a message from `sender` at `epoch` (none: from before epochs) may act on `scope`: anything above the floor,
	 * or the floor's own owner at the floor's epoch. Synchronous, so it can run inside a ledger step's admission slot.
	 */
	admits(scope: string, epoch: number | undefined, sender: string): boolean;
	/** The scope's floor in force, or `undefined` while no owner raised one (senpi#5916). */
	floorOf(scope: string): number | undefined;
}

/**
 * The owner of a scope's session: the brain principal, and, when the placement is claimed by CAS, the epoch its claim
 * recorded (SP6 `PlacementOwner`). A claim winner that died before raising its floor leaves the next owner more than one
 * epoch above the floor; that owner may raise to exactly its recorded epoch, and never above it (senpi#5860).
 */
export type ScopeOwner = string | { readonly principal: string; readonly epoch: number };

/** How many times the hand tries one owner-record read before the raise that needs it is refused. */
export const OWNER_RECORD_READ_ATTEMPTS = 3;
/** The wait before the second attempt; it doubles before each later one. */
export const OWNER_RECORD_READ_BACKOFF_MS = 100;
/** An attempt that has not settled by then has failed; its late answer is ignored. */
export const OWNER_RECORD_READ_TIMEOUT_MS = 2_000;

/**
 * A record read that failed every attempt (`refreshOwner` rejected, threw, or did not settle in time; the last attempt's
 * error is the `cause`). The hand cannot tell whether the raiser owns the scope, so the floor is refused
 * `peer_unauthorized` and this error goes to the executor's `onFault`: the session's gate settles on the refusal instead
 * of waiting for a `resend` (senpi#6040).
 */
export class OwnerRecordReadError extends Error {
	readonly scope: string;

	constructor(scope: string, cause: unknown) {
		super(`The owner record of scope ${scope} could not be read`, { cause });
		this.name = "OwnerRecordReadError";
		this.scope = scope;
	}
}

export interface HandEpochFenceOptions {
	/**
	 * The hand's copy of the record of the brain principal that owns each scope's session now: the embedder's placement
	 * record, which changes when the session moves. Only that owner raises the scope's floor; any other sender is refused,
	 * whatever grant it holds.
	 */
	readonly ownerOf: (scope: string) => ScopeOwner | undefined;
	/**
	 * Reads the record itself (record freshness, senpi#5860): called before a raise whose epoch is above the owner the
	 * hand believes (the copy, or a newer read), never for a raise at or below it, and coalesced per scope; a raise that
	 * joined a read already in flight reads once more when that read still leaves it ahead. It runs before the raise joins
	 * the ledger's admission line, so a slow read never holds a ledger step. A copy that names a bare principal is never
	 * refreshed; a missing copy, or a removal the newest read found, is. Without it, the copy decides.
	 *
	 * Any authenticated sender can force a read by raising above the copy: until the record is read, a new owner and a
	 * stale copy look the same. A sender holds at most one read in flight (its next raise that needs one waits for it),
	 * so it can force reads one after another but never in parallel (senpi#6040). With no copy (`ownerOf` answers nothing)
	 * and no kept read, every raise on the scope reads the record again: a read that finds no record there is not kept, so
	 * nothing grows for scope names the hand never had a record of, and each such raise costs its sender one read.
	 *
	 * A read need not settle: each attempt is bounded by `OWNER_RECORD_READ_TIMEOUT_MS`, and `signal` aborts when the hand
	 * abandons the attempt at that bound, so the read should stop its work then (its late answer is ignored either way).
	 * A read that rejects, throws or times out is tried again, up to `OWNER_RECORD_READ_ATTEMPTS` attempts with doubling
	 * backoff from `OWNER_RECORD_READ_BACKOFF_MS`; only then is the raise refused `peer_unauthorized`, with an
	 * `OwnerRecordReadError` to the executor's `onFault`.
	 */
	readonly refreshOwner?: (scope: string, signal: AbortSignal) => Promise<ScopeOwner | undefined>;
	/**
	 * Where floors persist: the hand's store, under its owner epoch, on the execution ledger's admission line, so a floor
	 * and every ledger step are ordered and a restarted hand keeps the floors it acked. Without it, floors live as long
	 * as the process.
	 */
	readonly durable?: {
		readonly store: DurableStore;
		readonly epoch: number;
		readonly admission: AdmissionLine;
	};
}

interface Floor {
	readonly epoch: number;
	readonly owner: string;
}

function decodeFloor(data: StoreValue): Floor {
	if (typeof data === "object" && data !== null && !Array.isArray(data) && "epoch" in data && "owner" in data) {
		const { epoch, owner } = data;
		if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 1 && typeof owner === "string")
			return { epoch, owner };
	}
	throw new Error("A stored epoch floor is malformed");
}

type RecordReader = NonNullable<HandEpochFenceOptions["refreshOwner"]>;

/**
 * One attempt at reading `scope`'s record, bounded in time: at the bound the attempt's signal aborts and the attempt
 * fails. It is an async function, so a `read` that throws synchronously rejects the attempt like any other failure.
 */
async function attemptRead(read: RecordReader, scope: string): Promise<ScopeOwner | undefined> {
	const attempt = new AbortController();
	const expired = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const reason = new Error(`No answer within ${OWNER_RECORD_READ_TIMEOUT_MS} ms`);
		attempt.abort(reason);
		expired.reject(reason);
	}, OWNER_RECORD_READ_TIMEOUT_MS);
	try {
		return await Promise.race([read(scope, attempt.signal), expired.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Reads `scope`'s record, retrying a failed attempt with doubling backoff; rejects `OwnerRecordReadError` after the last. */
async function readRecord(read: RecordReader, scope: string): Promise<ScopeOwner | undefined> {
	let failure: unknown;
	for (let attempt = 0; attempt < OWNER_RECORD_READ_ATTEMPTS; attempt++) {
		if (attempt > 0) {
			const backoff = Promise.withResolvers<void>();
			setTimeout(backoff.resolve, OWNER_RECORD_READ_BACKOFF_MS * 2 ** (attempt - 1));
			await backoff.promise;
		}
		try {
			return await attemptRead(read, scope);
		} catch (error) {
			failure = error;
		}
	}
	throw new OwnerRecordReadError(scope, failure);
}

/**
 * A hand's epoch floors, one per execution scope (brain/hand S35): the hand side of SP6's `EpochFence`. The floor
 * never lowers and remembers its owner, so after a move the old owner's delayed invoke, abort or ack is refused and a
 * rival at the new owner's epoch is fenced.
 */
export function createHandEpochFence(options: HandEpochFenceOptions): HandEpochFence {
	const { durable, ownerOf, refreshOwner } = options;
	const floors = new Map<string, Floor>();
	const ready = (async () => {
		if (durable === undefined) return;
		for (const document of await durable.store.scanDocuments(EPOCH_FLOOR_PREFIX))
			floors.set(document.key.slice(EPOCH_FLOOR_PREFIX.length), decodeFloor(document.data));
	})();

	const reading = new Map<string, Promise<ScopeOwner | undefined>>();
	/**
	 * The newest record read per scope (`undefined`: it found the record removed): until a newer read, it outranks any copy
	 * no newer than it. Kept only while it can change a decision: a removal is not kept for a scope with no copy and no
	 * earlier read, and a read is dropped once the copy names a later epoch, or the read's own owner at its epoch
	 * (senpi#6040).
	 */
	const lastRead = new Map<string, ScopeOwner | undefined>();
	/** Each sender's latest record read, settled or not; the sender's next read starts after it. */
	const readBy = new Map<string, Promise<unknown>>();
	const refreshed = (scope: string, read: RecordReader): Promise<ScopeOwner | undefined> => {
		const inFlight = reading.get(scope);
		if (inFlight !== undefined) return inFlight;
		const next = readRecord(read, scope)
			.then((owner) => {
				// Reads of one scope never overlap, so this one is the newest.
				if (owner !== undefined || lastRead.has(scope) || ownerOf(scope) !== undefined) lastRead.set(scope, owner);
				return owner;
			})
			.finally(() => reading.delete(scope));
		reading.set(scope, next);
		return next;
	};
	/** The owner the hand believes now: the copy, unless the newest read is newer than it or found the record removed. */
	const copyOf = (scope: string): ScopeOwner | undefined => {
		const copy = ownerOf(scope);
		// Fail closed: a missing copy, or a read that found the record removed, names no owner. A raise arriving then reads
		// the record before it joins the line (I1) and decides on the newest read at its turn (I2); a raise already on the
		// line with no read of its own is refused `peer_unauthorized`, since no read runs inside the line.
		if (copy === undefined || !lastRead.has(scope)) return copy;
		const read = lastRead.get(scope);
		if (read === undefined) return undefined;
		// Only a copy that names an epoch can catch up with a read that names one: a later epoch, or the read's own owner at
		// its epoch. A different principal at the read's epoch contradicts the read: fail closed until a newer read decides.
		if (typeof read === "object" && typeof copy === "object") {
			if (copy.epoch < read.epoch) return read;
			if (copy.epoch === read.epoch && copy.principal !== read.principal) return undefined;
			lastRead.delete(scope);
		}
		return copy;
	};
	const above = (owner: ScopeOwner | undefined, epoch: number): boolean =>
		typeof owner !== "string" && epoch > (owner?.epoch ?? 0);
	/** Whether the raise read the record (false: the copy decides at its turn on the admission line). */
	const readFor = async (scope: string, epoch: number, sender: string): Promise<boolean> => {
		if (refreshOwner === undefined || !above(copyOf(scope), epoch)) return false;
		const prior = readBy.get(sender);
		const own = (async () => {
			await prior;
			if (!above(copyOf(scope), epoch)) return false;
			// A read already in flight may have started before this raiser's claim landed; if it still leaves the raise ahead,
			// read once more (that read starts after this raise arrived, so after its claim).
			const joined = reading.has(scope);
			const first = await refreshed(scope, refreshOwner);
			if (joined && above(first, epoch)) await refreshed(scope, refreshOwner);
			return true;
		})();
		const settled = own.then(
			() => undefined,
			() => undefined,
		);
		readBy.set(sender, settled);
		void settled.then(() => {
			if (readBy.get(sender) === settled) readBy.delete(sender);
		});
		return own;
	};
	/** The owner a raise is decided on, at its turn: the newest read for its scope (its own or a later one), unless the
	 * copy names a higher epoch; with no read of its own, or once the copy caught up with the reads, the copy as the hand
	 * believes it then. */
	const ownerAtTurn = (scope: string, read: boolean): ScopeOwner | undefined => {
		if (!read || !lastRead.has(scope)) return copyOf(scope);
		const newest = lastRead.get(scope);
		if (newest === undefined) return undefined;
		const copy = ownerOf(scope);
		return typeof copy === "object" && typeof newest === "object" && copy.epoch > newest.epoch ? copy : newest;
	};

	const raiseNow = async (
		scope: string,
		epoch: number,
		sender: string,
		owner: ScopeOwner | undefined,
	): Promise<FloorRaise> => {
		const principal = typeof owner === "string" ? owner : owner?.principal;
		if (principal !== sender) return { kind: "refused", reason: "peer_unauthorized" };
		const recorded = typeof owner === "string" ? undefined : owner?.epoch;
		const current = floors.get(scope);
		const floor = current?.epoch ?? 0;
		if (epoch < floor) return { kind: "acked", floor };
		if (current !== undefined && epoch === floor)
			return current.owner === sender ? { kind: "acked", floor } : { kind: "refused", reason: "epoch_fenced" };
		// The record's owner below its recorded epoch (an instance that claimed twice): the floor in force, nothing moves.
		if (current !== undefined && recorded !== undefined && epoch < recorded) return { kind: "acked", floor };
		const reachable = recorded ?? floor + EPOCH_FLOOR_MAX_STEP;
		if (epoch > reachable) return { kind: "refused", reason: "epoch_step_exceeded" };
		// With no floor yet, an earlier instance of the record's owner opens it at the recorded epoch, never its own lower one:
		// its gate reads the higher ack as superseded, and the instance at the recorded epoch is acked when it raises.
		const next: Floor = { epoch: recorded ?? epoch, owner: sender };
		if (durable === undefined) floors.set(scope, next);
		else {
			const write = { op: "put" as const, key: `${EPOCH_FLOOR_PREFIX}${scope}`, data: { ...next } };
			await durable.store.commit(durable.epoch, [write], () => floors.set(scope, next));
		}
		return { kind: "acked", floor: next.epoch };
	};

	return {
		ready,
		async raise(scope, epoch, sender) {
			await ready;
			const read = await readFor(scope, epoch, sender);
			const run = (): Promise<FloorRaise> => raiseNow(scope, epoch, sender, ownerAtTurn(scope, read));
			return durable === undefined ? run() : durable.admission.admit(run);
		},
		floorOf: (scope) => floors.get(scope)?.epoch,
		admits(scope, epoch, sender) {
			const floor = floors.get(scope);
			if (floor === undefined) return true;
			const at = epoch ?? 0;
			return at > floor.epoch || (at === floor.epoch && floor.owner === sender);
		},
	};
}

/**
 * The hand's answer to a floor on `scope`: a hand with no fence refuses it, so its session never dispatches unfenced. A
 * failed owner-record read is answered too (refused, the error to `onFault`), so the session's gate never waits on it;
 * any other failure rejects, as from a hand that died.
 */
export async function answerFloor(
	fence: HandEpochFence | undefined,
	scope: string,
	epoch: number,
	sender: string,
	onFault: (error: unknown) => void,
): Promise<RemoteHandMessage> {
	if (fence === undefined) return { kind: "floor_refused", reason: "epoch_unsupported" };
	let raised: FloorRaise;
	try {
		raised = await fence.raise(scope, epoch, sender);
	} catch (error) {
		if (!(error instanceof OwnerRecordReadError)) throw error;
		onFault(error);
		raised = { kind: "refused", reason: "peer_unauthorized" };
	}
	return raised.kind === "acked"
		? { kind: "floor_ack", floor: raised.floor }
		: { kind: "floor_refused", reason: raised.reason };
}

/**
 * The hand's `epoch_fenced` refusal of `call` on `scope`: it echoes the call's epoch and the floor in force
 * (senpi#6034), so a session that owns the scope at a newer epoch re-issues the call there. It is only a reply: nothing
 * about it is recorded.
 */
export function fencedRefusal(fence: HandEpochFence | undefined, scope: string, call: RemoteInvoke): RemoteRefused {
	const floor = fence?.floorOf(scope);
	return {
		kind: "refused",
		executionId: call.executionId,
		reason: "epoch_fenced",
		...(call.epoch === undefined ? {} : { epoch: call.epoch }),
		...(floor === undefined ? {} : { floor }),
	};
}

/** A ledger reply for `call`, with the echo added when it is an `epoch_fenced` refusal (see {@link fencedRefusal}). */
export function echoFloor(
	fence: HandEpochFence | undefined,
	scope: string,
	call: RemoteInvoke,
	message: RemoteHandMessage,
): RemoteHandMessage {
	return message.kind === "refused" && message.reason === "epoch_fenced" ? fencedRefusal(fence, scope, call) : message;
}
