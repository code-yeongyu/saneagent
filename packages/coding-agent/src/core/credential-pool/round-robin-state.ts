export interface RoundRobinSession {
	readonly offset: number;
	account?: string;
}

/** Affinity keys one provider holds a turn for; the least recently used one is forgotten first. */
export const MAX_ROUND_ROBIN_SESSIONS = 256;

/** Process-local cursors spread new affinity keys; remembered choices keep their prompt caches local. */
class RoundRobinState {
	readonly #providers = new Map<string, { next: number; sessions: Map<string, RoundRobinSession> }>();

	session(provider: string, affinityKey?: string): RoundRobinSession {
		let state = this.#providers.get(provider);
		if (state === undefined) {
			state = { next: 0, sessions: new Map() };
			this.#providers.set(provider, state);
		}
		const held = affinityKey === undefined ? undefined : state.sessions.get(affinityKey);
		const session = held ?? { offset: state.next++ };
		if (affinityKey === undefined) return session;
		state.sessions.delete(affinityKey);
		state.sessions.set(affinityKey, session);
		for (const oldest of state.sessions.keys()) {
			if (state.sessions.size <= MAX_ROUND_ROBIN_SESSIONS) break;
			state.sessions.delete(oldest);
		}
		return session;
	}

	/**
	 * The turn a request would start from without taking one: a pinned request or one with account fallback off
	 * never advances the cursor (senpi#5100), so it reads the held turn or the next one.
	 */
	peek(provider: string, affinityKey?: string): RoundRobinSession {
		const state = this.#providers.get(provider);
		const held = affinityKey === undefined ? undefined : state?.sessions.get(affinityKey);
		return held ?? { offset: state?.next ?? 0 };
	}
}

export const roundRobinState = new RoundRobinState();
