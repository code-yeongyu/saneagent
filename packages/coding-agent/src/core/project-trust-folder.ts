import { type ProjectTrustDecision, ProjectTrustStore } from "./trust-manager.ts";
import { hasTrustRequiringProjectResourcesAsync } from "./trust-requiring-resources.ts";
import { projectTrustKey, trustStoreWriteSequence, trustWithdrawnSince } from "./trust-store-write-log.ts";

/**
 * What the trust store held for the folder at one look: its revision (`undefined`: not read, so the next look reads),
 * and the nearest decision (`null`: none).
 */
interface StoreLook {
	readonly revision: string | undefined;
	readonly decision: ProjectTrustDecision;
}

/**
 * What the store held for the folder when the session's trust was decided: the nearest decision (`null`: none),
 * `"unreadable"` (that read failed), or `undefined` (not read: the first look is the basis, and withdraws nothing).
 */
export type ProjectTrustBasis = ProjectTrustDecision | "unreadable" | undefined;

/**
 * The folder a settings manager decides trust for, and the cached facts that can withdraw that trust. Reading the cache
 * never touches the disk; `probe()` refreshes it asynchronously, and every gated action awaits a probe first.
 */
export class ProjectTrustFolder {
	readonly cwd: string;
	readonly agentDir: string;
	/** Trusted only because the folder held nothing that asks for a decision at open: nobody decided. */
	#implicit: boolean;
	#lapsed = false;
	#seenWrites = trustStoreWriteSequence();
	/** The folder as the trust store keys it, fixed at open so the first read already matches a saved decision. */
	readonly #key: string;
	readonly #store: ProjectTrustStore;
	/**
	 * The latest successful look at the store; the first is the decision the session's trust was read at, or nothing when
	 * that decision is not known (the first look becomes it).
	 */
	#storeLook: StoreLook | undefined;
	/** The look in progress; every `refreshStore()` runs after the one before it. */
	#looking: Promise<void> = Promise.resolve();
	/** The last look at the store failed: no saved decision is known, so nothing it decides is trusted until one succeeds. */
	#unreadable = false;
	/** A look found a "Do not trust" saved since the one before it, by any process; taken by `takeStoreWithdrawal()`. */
	#storeWithdrawn = false;

	/**
	 * A "Do not trust" saved after `basis` withdraws the trust at the next look, while one already in it does not (a trust
	 * given for the session over it). Nothing is read here: the folder only compares later, asynchronous looks with it.
	 */
	constructor(cwd: string, agentDir: string, implicit: boolean, basis: ProjectTrustBasis) {
		this.cwd = cwd;
		this.#key = projectTrustKey(cwd);
		this.agentDir = agentDir;
		this.#implicit = implicit;
		this.#store = new ProjectTrustStore(agentDir);
		// An unreadable store decides nothing: untrusted until a look reads it.
		this.#unreadable = basis === "unreadable";
		this.#storeLook =
			basis === undefined ? undefined : { revision: undefined, decision: basis === "unreadable" ? null : basis };
	}

	get implicit(): boolean {
		return this.#implicit;
	}

	/** A trust decision was made: the trust is no longer implicit, so new folder content no longer withdraws it. */
	decided(): void {
		this.#implicit = false;
		this.#lapsed = false;
	}

	/** Cached: the last look at the trust store failed, so the trust it backs is not known. */
	get unreadable(): boolean {
		return this.#unreadable;
	}

	/** Cached: the last probe found content that asks for a decision in a folder trusted only implicitly. */
	lapsed(): boolean {
		return this.#implicit && this.#lapsed;
	}

	/**
	 * In memory: a "Do not trust" for the folder was saved in this process since the last call, or the last
	 * `refreshStore()` found one saved by any process.
	 */
	takeStoreWithdrawal(): boolean {
		const withdrawn = this.#storeWithdrawn || trustWithdrawnSince(this.#key, this.#seenWrites);
		this.#storeWithdrawn = false;
		this.#seenWrites = trustStoreWriteSequence();
		return withdrawn;
	}

	/**
	 * Looks at the trust store again, asynchronously: when its revision moved since the last look (a write by any process
	 * or engine copy), the folder's nearest decision is read anew, and a "Do not trust" that was not there at the last look
	 * withdraws the trust at the next read. A failed look rejects, so the gate awaiting it refuses, and leaves the folder
	 * `unreadable` until a look succeeds; the next look still compares with the last successful one, so a "Do not trust"
	 * saved across a failed look is seen.
	 */
	async refreshStore(): Promise<void> {
		const look = this.#looking
			.then(() => this.#lookAtStore(this.#storeLook))
			.then(
				(current) => {
					this.#storeLook = current;
					this.#unreadable = false;
				},
				(error: unknown) => {
					this.#unreadable = true;
					throw error;
				},
			);
		// The next look only waits for this one; this look's failure is reported to its own caller below.
		this.#looking = look.catch(() => undefined);
		await look;
	}

	/** The store as it is now, compared with `previous`: a "Do not trust" that was not there withdraws the trust. */
	async #lookAtStore(previous: StoreLook | undefined): Promise<StoreLook> {
		if (previous?.revision !== undefined && previous.revision === (await this.#store.revision())) return previous;
		const { revision, entry } = await this.#store.readNearestEntry(this.#key);
		const decision = entry?.decision ?? null;
		if (decision === false && previous !== undefined && previous.decision !== false) this.#storeWithdrawn = true;
		return { revision, decision };
	}

	/** Refreshes the cache asynchronously; true when an implicit trust has lapsed. */
	async probe(): Promise<boolean> {
		if (!this.#implicit) return false;
		const lapsed = await hasTrustRequiringProjectResourcesAsync(this.cwd, this.agentDir);
		// A decision made while the probe ran wins over what it found.
		if (this.#implicit) this.#lapsed = lapsed;
		return this.lapsed();
	}
}
