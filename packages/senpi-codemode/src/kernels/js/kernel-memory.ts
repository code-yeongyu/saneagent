import type { HostToKernelMessage, KernelToHostMessage } from "../../bridge/protocol.ts";
import type { ResultMessage } from "./kernel-contract.ts";
import { type JavaScriptMemoryReading, KernelMemoryBridge } from "./kernel-memory-bridge.ts";
import type { JavaScriptKernelOptions } from "./local-module-loader.ts";
import { JavaScriptProcessMemoryHost } from "./process-memory-host.ts";

/**
 * The kernel's one view of memory: the worker's heap bridge, or in process mode the child process's footprint.
 */
export class JavaScriptKernelMemory {
	readonly #bridge: KernelMemoryBridge;
	readonly #process: JavaScriptProcessMemoryHost | null;
	readonly #pid: () => number | undefined;

	constructor(options: JavaScriptKernelOptions, pid: () => number | undefined) {
		const processMode = options.isolation === "process";
		this.#bridge = new KernelMemoryBridge(processMode ? undefined : options.memory, options.onMemoryCollected);
		this.#process =
			processMode && options.processMemory !== undefined
				? new JavaScriptProcessMemoryHost(options.processMemory.thresholds, options.processMemory.readFootprint)
				: null;
		this.#pid = pid;
	}

	get lastLiveBytes(): number | undefined {
		return this.#process === null ? this.#bridge.lastLiveBytes : this.#process.lastLiveBytes(this.#pid);
	}

	/** A reading between cells. The worker is asked only through `post`, given when a worker is ready to answer. */
	async query(
		post: ((message: HostToKernelMessage) => void) | undefined,
	): Promise<JavaScriptMemoryReading | undefined> {
		if (this.#process !== null) return this.#process.query(this.#pid);
		return post === undefined ? undefined : await this.#bridge.query(post);
	}

	consume(message: KernelToHostMessage): boolean {
		return this.#bridge.consume(message);
	}

	settled(message: ResultMessage): ResultMessage {
		if (this.#process !== null) return this.#process.settled(message, this.#pid);
		return this.#bridge.settled(message);
	}

	/** Whether the kernel should restart for memory now; only once nothing is running or queued (`idle`). */
	claimRecycle(idle: boolean): boolean {
		const worker = this.#bridge.claimRecycle(idle);
		return this.#process?.claimRecycle(idle) === true || worker;
	}

	/** The worker was retired: pending readings fail. */
	workerLost(error: Error): void {
		this.#bridge.workerLost(error);
	}

	/** The kernel crashed: pending readings fail and process-mode memory policy resets. */
	crashed(error: Error): void {
		this.#bridge.workerLost(error);
		this.#process?.workerLost();
	}
}
