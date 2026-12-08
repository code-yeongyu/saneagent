import { KernelGlobalsLedger } from "../../extension/kernel-globals-ledger.ts";
import { hasLostState, lostGlobalNames, replacedKernelNotice, restartNotice } from "../shared/kernel-death.ts";
import type { ResultMessage } from "./kernel-contract.ts";

interface PendingRestartNotice {
	readonly notice: string;
	readonly lostGlobals: readonly string[];
}

export class JsGlobalsLifecycle {
	readonly #openPromise: Promise<KernelGlobalsLedger>;
	#ledger: KernelGlobalsLedger = KernelGlobalsLedger.inMemory();
	#pending: PendingRestartNotice | null = null;

	constructor(artifactsDir: string | undefined) {
		this.#openPromise = KernelGlobalsLedger.open(artifactsDir, "js");
	}

	async ready(): Promise<void> {
		this.#ledger = await this.#openPromise;
	}

	observe(result: ResultMessage): void {
		this.#ledger.observe(result);
	}

	onWorkerLost(reason: string, options: { readonly announceIfEmpty?: boolean } = {}): void {
		const lost = this.#ledger.takeLost();
		if (!hasLostState(lost) && options.announceIfEmpty !== true) return;
		this.#pending = {
			notice: restartNotice("js", reason, lost),
			lostGlobals: lostGlobalNames(lost),
		};
	}

	onReset(): void {
		this.#ledger.clear();
		this.#pending = null;
	}

	annotateSettled(result: ResultMessage, observed: ResultMessage = result, loadedPath?: string): ResultMessage {
		this.#ledger.observe(observed, result.ok ? loadedPath : undefined);
		const inherited = this.#ledger.takeInherited();
		if (this.#pending !== null) {
			const { notice, lostGlobals } = this.#pending;
			this.#pending = null;
			return {
				...result,
				notice,
				kernelState: "restarted",
				...(lostGlobals.length > 0 ? { lostGlobals: [...lostGlobals] } : {}),
			};
		}
		if (hasLostState(inherited)) {
			const lostGlobals = lostGlobalNames(inherited);
			return {
				...result,
				notice: replacedKernelNotice("js", inherited),
				kernelState: "restarted",
				...(lostGlobals.length > 0 ? { lostGlobals: [...lostGlobals] } : {}),
			};
		}
		return result;
	}

	async flush(): Promise<void> {
		const ledger = await this.#openPromise;
		await ledger.flush();
	}
}
