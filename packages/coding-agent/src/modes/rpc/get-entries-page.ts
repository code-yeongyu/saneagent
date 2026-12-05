/**
 * Bounded `get_entries` answers (senpi#3534). One response line rides the connection's event queue,
 * which fails the whole connection closed past 64 MiB (`socket-event-fanout.ts`), so a history read
 * is cut into pages a client walks with `since`, and an unpaged read that would not fit is refused
 * with `response_too_large` instead of taking the connection (and every session on it) down.
 */

/** The largest answer one unpaged read may produce: well under the 64 MiB connection queue bound. */
export const RPC_RESPONSE_BYTE_BUDGET = 48 * 1024 * 1024;
export const DEFAULT_ENTRY_PAGE_BYTES = 8 * 1024 * 1024;
/** How long a page walk may pause before the full-history view it holds is let go. */
export const ENTRY_WALK_HOLD_MS = 30_000;

let responseByteBudget = RPC_RESPONSE_BYTE_BUDGET;

/** The byte budget one answer may use; tests lower it to reach the refusal without a 48 MiB history. */
export function currentResponseByteBudget(): number {
	return responseByteBudget;
}

export function setResponseByteBudgetForTesting(bytes: number): () => void {
	const previous = responseByteBudget;
	responseByteBudget = bytes;
	return () => {
		responseByteBudget = previous;
	};
}

export interface EntryPageRequest {
	readonly limit?: number;
	/** The newest `tail` entries of the range, read backwards (senpi#4267); never combined with `limit`. */
	readonly tail?: number;
	readonly maxBytes?: number;
}

export interface EntryPage<T> {
	readonly entries: T[];
	readonly hasMore: boolean;
	readonly nextSince?: string;
	/** Serialized size of the page's first entry (0 for an empty page): one entry past the budget cannot be sent. */
	readonly firstEntryBytes: number;
}

export type EntryPageBounds =
	| {
			readonly ok: true;
			readonly paged: boolean;
			readonly limit?: number;
			readonly tail?: number;
			readonly maxBytes: number;
	  }
	| { readonly ok: false; readonly message: string };

export function entryPageBounds(request: EntryPageRequest): EntryPageBounds {
	const { limit, tail, maxBytes } = request;
	if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
		return { ok: false, message: "limit must be a positive integer" };
	if (tail !== undefined && !(Number.isInteger(tail) && tail > 0))
		return { ok: false, message: "tail must be a positive integer" };
	if (limit !== undefined && tail !== undefined)
		return { ok: false, message: "limit and tail cannot be combined: limit pages forward, tail backward" };
	if (maxBytes !== undefined && !(Number.isInteger(maxBytes) && maxBytes > 0))
		return { ok: false, message: "maxBytes must be a positive integer" };
	if (limit === undefined && tail === undefined && maxBytes === undefined)
		return { ok: true, paged: false, maxBytes: responseByteBudget };
	return {
		ok: true,
		paged: true,
		...(limit === undefined ? {} : { limit }),
		...(tail === undefined ? {} : { tail }),
		maxBytes: Math.min(maxBytes ?? DEFAULT_ENTRY_PAGE_BYTES, responseByteBudget),
	};
}

/**
 * A forward page built from the range's entries as they stream past (senpi#3968): it takes entries in order until the
 * count or the serialized byte size would pass the bounds, and holds only what it took. The first entry is always
 * taken, so a page always moves the cursor forward even when one entry alone is larger than `maxBytes`. Only the page
 * is projected, so a large history never builds one giant answer.
 */
export class ForwardEntryPage<S extends { readonly id: string }, T> {
	private readonly project: (entry: S) => T;
	private readonly bounds: { readonly limit?: number; readonly maxBytes: number };
	private readonly page: T[] = [];
	private bytes = 0;
	private firstEntryBytes = 0;
	private lastId: string | undefined;
	private more = false;

	constructor(project: (entry: S) => T, bounds: { readonly limit?: number; readonly maxBytes: number }) {
		this.project = project;
		this.bounds = bounds;
	}

	/** Whether the page is final: it took all it can and one more entry of the range exists. */
	get settled(): boolean {
		return this.more;
	}

	/** Offers the range's next entry; false once the page is settled and no later entry changes it. */
	add(entry: S): boolean {
		if (this.more) return false;
		const taken = this.page.length;
		if (this.bounds.limit !== undefined && taken >= this.bounds.limit) {
			this.more = true;
			return false;
		}
		const projected = this.project(entry);
		const size = Buffer.byteLength(JSON.stringify(projected)) + 1;
		if (taken > 0 && this.bytes + size > this.bounds.maxBytes) {
			this.more = true;
			return false;
		}
		if (taken === 0) this.firstEntryBytes = size;
		this.page.push(projected);
		this.bytes += size;
		this.lastId = entry.id;
		return true;
	}

	result(): EntryPage<T> {
		return {
			entries: this.page,
			hasMore: this.more,
			...(this.more && this.lastId !== undefined ? { nextSince: this.lastId } : {}),
			firstEntryBytes: this.firstEntryBytes,
		};
	}
}

export interface TailEntryPage<T> {
	/** In append order: the oldest of the page first. */
	readonly entries: T[];
	readonly hasMore: boolean;
	/** The oldest entry id the page returned, while older entries remain: pass it as the next `before`. */
	readonly nextBefore?: string;
	/** Serialized size of the page's newest entry (0 for an empty page). */
	readonly firstEntryBytes: number;
}

interface HeldTailEntry<T> {
	readonly id: string;
	readonly projected: T;
	readonly size: number;
}

/**
 * The newest entries of the range, until the count or the byte size would pass the bounds, answered in append order.
 * The range streams past oldest first, so the page is a window over its end: each entry joins it and the oldest leave
 * while the window is past the bounds, so it holds at most the page (senpi#3968). The newest entry is always kept, so a
 * backward walk always moves even when one entry alone is larger than `maxBytes`. The longest suffix within the bounds
 * after an entry joins always extends the one before it, so the window is the page reading backwards would take.
 */
export class TailEntryPageWindow<S extends { readonly id: string }, T> {
	private readonly project: (entry: S) => T;
	private readonly bounds: { readonly tail?: number; readonly maxBytes: number };
	private held: HeldTailEntry<T>[] = [];
	/** Index of the oldest held entry: the window drops from the front without shifting every step. */
	private start = 0;
	private bytes = 0;
	private dropped = false;

	constructor(project: (entry: S) => T, bounds: { readonly tail?: number; readonly maxBytes: number }) {
		this.project = project;
		this.bounds = bounds;
	}

	add(entry: S): void {
		const projected = this.project(entry);
		const size = Buffer.byteLength(JSON.stringify(projected)) + 1;
		this.held.push({ id: entry.id, projected, size });
		this.bytes += size;
		for (;;) {
			const count = this.held.length - this.start;
			const overCount = this.bounds.tail !== undefined && count > this.bounds.tail;
			if (!overCount && !(count > 1 && this.bytes > this.bounds.maxBytes)) break;
			const oldest = this.held[this.start];
			if (oldest === undefined) break;
			this.bytes -= oldest.size;
			this.start++;
			this.dropped = true;
		}
		if (this.start > 64 && this.start * 2 > this.held.length) {
			this.held = this.held.slice(this.start);
			this.start = 0;
		}
	}

	result(): TailEntryPage<T> {
		const window = this.held.slice(this.start);
		const oldest = window[0];
		return {
			entries: window.map((entry) => entry.projected),
			hasMore: this.dropped,
			...(this.dropped && oldest !== undefined ? { nextBefore: oldest.id } : {}),
			firstEntryBytes: window.at(-1)?.size ?? 0,
		};
	}
}

const heldWalks = new WeakMap<object, ReturnType<typeof setTimeout>>();

/**
 * Keeps a page walk's full-history view for the next page, and lets it go after `ENTRY_WALK_HOLD_MS` without
 * one: a client that stops mid-walk must not pin the whole history of a session that is already idle.
 */
export function holdEntryWalk(owner: object, release: () => void): void {
	endEntryWalk(owner);
	const timer = setTimeout(() => {
		heldWalks.delete(owner);
		release();
	}, ENTRY_WALK_HOLD_MS);
	timer.unref?.();
	heldWalks.set(owner, timer);
}

export function endEntryWalk(owner: object): void {
	const timer = heldWalks.get(owner);
	if (timer === undefined) return;
	clearTimeout(timer);
	heldWalks.delete(owner);
}
