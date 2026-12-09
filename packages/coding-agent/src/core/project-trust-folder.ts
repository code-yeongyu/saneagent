import { hasTrustRequiringProjectResourcesAsync } from "./trust-requiring-resources.ts";
import { projectTrustKey, trustStoreWriteSequence, trustWithdrawnSince } from "./trust-store-write-log.ts";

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

	constructor(cwd: string, agentDir: string, implicit: boolean) {
		this.cwd = cwd;
		this.#key = projectTrustKey(cwd);
		this.agentDir = agentDir;
		this.#implicit = implicit;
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

	/** In memory: a "Do not trust" for the folder was saved in this process since the last call. */
	takeStoreWithdrawal(): boolean {
		const withdrawn = trustWithdrawnSince(this.#key, this.#seenWrites);
		this.#seenWrites = trustStoreWriteSequence();
		return withdrawn;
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
