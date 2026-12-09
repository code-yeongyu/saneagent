import { type ProjectTrustDecision, ProjectTrustStore } from "./trust-manager.ts";
import { hasTrustRequiringProjectResourcesAsync } from "./trust-requiring-resources.ts";
import { projectTrustKey, trustStoreWriteSequence, trustWithdrawnSince } from "./trust-store-write-log.ts";

/** What the trust store held for the folder at one look: its revision, and the nearest decision (`undefined`: none). */
interface StoreLook {
	readonly revision: string;
	readonly decision: ProjectTrustDecision | undefined;
}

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
	/** The latest look at the store, taken first at open; every `refreshStore()` chains the next one onto it. */
	#storeLook: Promise<StoreLook>;
	/** A look found a "Do not trust" saved since the one before it, by any process; taken by `takeStoreWithdrawal()`. */
	#storeWithdrawn = false;

	constructor(cwd: string, agentDir: string, implicit: boolean) {
		this.cwd = cwd;
		this.#key = projectTrustKey(cwd);
		this.agentDir = agentDir;
		this.#implicit = implicit;
		this.#store = new ProjectTrustStore(agentDir);
		this.#storeLook = this.#lookAtStore(undefined);
		// Awaited by the next refresh, which reports its failure; this only keeps an unrefreshed manager from an unhandled rejection.
		this.#storeLook.catch(() => undefined);
	}

	get implicit(): boolean {
		return this.#implicit;
	}

	/** A trust decision was made: the trust is no longer implicit, so new folder content no longer withdraws it. */
	decided(): void {
		this.#implicit = false;
		this.#lapsed = false;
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
	 * withdraws the trust at the next read. A failed look rejects, so the gate awaiting it refuses.
	 */
	async refreshStore(): Promise<void> {
		const look = this.#storeLook.then(
			(previous) => this.#lookAtStore(previous),
			() => this.#lookAtStore(undefined),
		);
		this.#storeLook = look;
		await look;
	}

	/** The store as it is now; `previous` undefined takes the first look, which withdraws nothing. */
	async #lookAtStore(previous: StoreLook | undefined): Promise<StoreLook> {
		if (previous !== undefined && previous.revision === (await this.#store.revision())) return previous;
		const { revision, entry } = await this.#store.readNearestEntry(this.#key);
		const decision = entry?.decision ?? undefined;
		if (previous !== undefined && decision === false && previous.decision !== false) this.#storeWithdrawn = true;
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
