import type { SessionEntry } from "./session-manager.ts";

/**
 * A fold over a session's whole history, in append order (senpi#2537).
 *
 * Per-turn readers that only need "the latest X" or "everything since the last Y" used to call `getEntries()`.
 * On a compacted session that builds and keeps a full-history view of the file, and a stream that never settles
 * idle never released it. A reducer instead keeps only its own state: the history is read once per session load,
 * and every later call folds just the entries appended since.
 *
 * The reducer must be a stable (module-level) object, because its state is memoized per reducer. `add` may update
 * the state in place; callers must treat the returned state as read-only. A reducer must not rely on `parentId`: an
 * entry kept across a compaction can arrive with its link to the trimmed part rewritten, as `getEntries()` shows it.
 */
export interface HistoryReducer<S> {
	readonly initial: () => S;
	readonly add: (state: S, entry: SessionEntry) => S;
}

export interface HistorySource {
	/** Changes whenever the history is replaced (new session, file load, reload); never on append or mirror trim. */
	readonly generation: () => number;
	/** Entries in the whole history, including any a trim left only on disk. */
	readonly count: () => number;
	/** The entries appended after the first `count`, or undefined when the mirror cannot supply them without IO. */
	readonly appendedSince: (count: number) => readonly SessionEntry[] | undefined;
	/**
	 * The whole history as of the call, in append order, materialized one entry at a time and not kept (senpi#3968):
	 * the first `count` entries, `count` taken when the fold started.
	 */
	readonly readAll: (count: number, signal: AbortSignal | undefined) => AsyncIterable<SessionEntry>;
}

/** A history the reader primed its reducers on (senpi#3968): `peekHistory` answers them without IO. */
export interface PrimedHistory {
	peekHistory<S>(reducer: HistoryReducer<S>): S | undefined;
}

/**
 * The state of a reducer the caller primed with an awaited `reduceHistory` when it opened the session. Throws when it was
 * not: a synchronous reader never answers from a fold it did not run.
 */
export function primedHistory<S>(history: PrimedHistory, reducer: HistoryReducer<S>): S {
	const state = history.peekHistory(reducer);
	if (state === undefined) {
		throw new Error(
			"A session history reducer was read before it was primed with an awaited reduceHistory (senpi#3968)",
		);
	}
	return state;
}

/** One reducer folding a history as it is loaded, then handed to the session's reductions. */
interface LoadFold {
	add(entry: SessionEntry): void;
	seed(reductions: HistoryReductions, generation: number, count: number): void;
}

const loadFoldFactories: (() => LoadFold)[] = [];
const registeredFolds: HistoryReducer<unknown>[] = [];

function loadFold<S>(reducer: HistoryReducer<S>): LoadFold {
	let state = reducer.initial();
	return {
		add: (entry) => {
			state = reducer.add(state, entry);
		},
		seed: (reductions, generation, count) => reductions.seed(reducer, generation, count, state),
	};
}

/**
 * Registers reducers the session reads synchronously (`peekHistory`), to be folded while a session file loads (senpi#3968):
 * the load sees every entry with its bodies once, so they answer right after an open without a read of their own.
 */
export function foldAtLoad<T extends unknown[]>(...reducers: { readonly [K in keyof T]: HistoryReducer<T[K]> }): void {
	for (const reducer of reducers) {
		loadFoldFactories.push(() => loadFold(reducer));
		registeredFolds.push(reducer);
	}
}

/** The registered folds for one load; `seed` hands their states to the loaded session's reductions. */
export class LoadFolds {
	private readonly folds = loadFoldFactories.map((create) => create());
	private failed = false;

	add(entry: SessionEntry): void {
		if (this.failed) return;
		try {
			for (const fold of this.folds) fold.add(entry);
		} catch {
			// A reducer that throws on this history is folded again by its first awaited read, like any cold fold.
			this.failed = true;
		}
	}

	seed(reductions: HistoryReductions, generation: number, count: number): void {
		if (this.failed) return;
		for (const fold of this.folds) fold.seed(reductions, generation, count);
	}
}

interface Reduction {
	readonly generation: number;
	readonly count: number;
	readonly state: unknown;
}

export class HistoryReductions {
	private readonly source: HistorySource;
	private reductions = new WeakMap<object, Reduction>();

	constructor(source: HistorySource) {
		this.source = source;
	}

	async reduce<S>(reducer: HistoryReducer<S>, signal?: AbortSignal): Promise<S> {
		const generation = this.source.generation();
		const count = this.source.count();
		const previous = this.reductions.get(reducer);
		if (previous !== undefined && previous.generation === generation && previous.count <= count) {
			// The state was produced by this reducer, so it has type S.
			const state = previous.state as S;
			if (previous.count === count) return state;
			const appended = this.source.appendedSince(previous.count);
			if (appended !== undefined) return this.store(reducer, generation, count, this.fold(reducer, state, appended));
		}
		const state = await this.foldAll(reducer, this.source.readAll(count, signal));
		// A history replaced while the fold read keeps no memo: the next call folds the new one.
		if (generation !== this.source.generation()) return state;
		return this.store(reducer, generation, count, state);
	}

	/**
	 * Folds every reducer `peek` cannot answer in one pass over the history (one read of each body for all of them), so a
	 * session that reads several folds synchronously primes them with a single read.
	 */
	async prime<T extends readonly unknown[]>(
		reducers: { readonly [K in keyof T]: HistoryReducer<T[K]> },
		signal?: AbortSignal,
	): Promise<void> {
		const cold = reducers.filter((reducer) => this.peek(reducer) === undefined);
		if (cold.length === 0) return;
		const generation = this.source.generation();
		const count = this.source.count();
		const states = cold.map((reducer) => reducer.initial());
		try {
			for await (const entry of this.source.readAll(count, signal)) {
				for (const [index, reducer] of cold.entries()) states[index] = reducer.add(states[index], entry);
			}
		} catch (error) {
			for (const reducer of cold) this.reductions.delete(reducer);
			throw error;
		}
		if (generation !== this.source.generation()) return;
		for (const [index, reducer] of cold.entries()) this.store(reducer, generation, count, states[index]);
	}

	/**
	 * The reducer's state when it is known without IO: a fold an awaited `reduce` memoized for this history, extended by
	 * the entries appended since, or a fold of a history held whole in memory. Undefined when the history must be read
	 * from the file (a paged session never folded by `reduce`, or a string gone from memory).
	 */
	peek<S>(reducer: HistoryReducer<S>): S | undefined {
		const generation = this.source.generation();
		const count = this.source.count();
		const previous = this.reductions.get(reducer);
		if (previous === undefined || previous.generation !== generation || previous.count > count) {
			const whole = this.source.appendedSince(0);
			return whole === undefined
				? undefined
				: this.store(reducer, generation, count, this.fold(reducer, reducer.initial(), whole));
		}
		// The state was produced by this reducer, so it has type S.
		const state = previous.state as S;
		if (previous.count === count) return state;
		const appended = this.source.appendedSince(previous.count);
		return appended === undefined
			? undefined
			: this.store(reducer, generation, count, this.fold(reducer, state, appended));
	}

	/** A fold that throws may have updated the memoized state in place, so the memo goes and the next call starts over. */
	private fold<S>(reducer: HistoryReducer<S>, initial: S, entries: Iterable<SessionEntry>): S {
		try {
			let state = initial;
			for (const entry of entries) state = reducer.add(state, entry);
			return state;
		} catch (error) {
			this.reductions.delete(reducer);
			throw error;
		}
	}

	private async foldAll<S>(reducer: HistoryReducer<S>, entries: AsyncIterable<SessionEntry>): Promise<S> {
		try {
			let state = reducer.initial();
			for await (const entry of entries) state = reducer.add(state, entry);
			return state;
		} catch (error) {
			this.reductions.delete(reducer);
			throw error;
		}
	}

	/**
	 * Brings every registered synchronous fold (`foldAtLoad`) up to date while the whole history is still in memory, so a
	 * mirror trim does not leave them answerable only by a read (senpi#3968). A reducer that throws is folded again by its
	 * first awaited read.
	 */
	keepRegisteredFolds(): void {
		for (const reducer of registeredFolds) {
			try {
				this.peek(reducer);
			} catch {
				// peek dropped its memo; the reducer starts over on its next read.
			}
		}
	}

	/** Takes a fold the session computed while its history loaded, as if `reduce` had folded it. */
	seed<S>(reducer: HistoryReducer<S>, generation: number, count: number, state: S): void {
		this.store(reducer, generation, count, state);
	}

	private store<S>(reducer: HistoryReducer<S>, generation: number, count: number, state: S): S {
		this.reductions.set(reducer, { generation, count, state });
		return state;
	}
}
