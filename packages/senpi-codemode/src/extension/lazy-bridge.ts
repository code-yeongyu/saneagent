import { type BridgeServerHandle, type BridgeServerOptions, startBridgeServer } from "../bridge/http-server.ts";
import type { BridgeEndpoint } from "./session-manager-contract.ts";

export class LazyBridge {
	readonly #createOptions: () => BridgeServerOptions;
	readonly #start: typeof startBridgeServer;
	#handle: BridgeServerHandle | undefined;
	#starting: Promise<BridgeServerHandle> | undefined;
	#closeOnDispose: Promise<void> | undefined;
	#disposed = false;

	constructor(createOptions: () => BridgeServerOptions, start: typeof startBridgeServer = startBridgeServer) {
		this.#createOptions = createOptions;
		this.#start = start;
	}

	current(): BridgeEndpoint | undefined {
		return this.#handle === undefined ? undefined : { port: this.#handle.port, token: this.#handle.token };
	}

	async ensure(): Promise<BridgeServerHandle> {
		if (this.#disposed) throw new Error("codemode bridge server is disposed");
		if (this.#handle !== undefined) return this.#handle;
		if (this.#starting !== undefined) return await this.#starting;
		const starting = this.#start(this.#createOptions()).then(
			async (handle) => {
				if (this.#starting === starting) this.#starting = undefined;
				if (this.#disposed) {
					this.#closeOnDispose = handle.close();
					await this.#closeOnDispose;
					throw new Error("codemode bridge server is disposed");
				}
				this.#handle = handle;
				return handle;
			},
			(error) => {
				if (this.#starting === starting) this.#starting = undefined;
				throw error;
			},
		);
		this.#starting = starting;
		return await starting;
	}

	async close(): Promise<void> {
		this.#disposed = true;
		const starting = this.#starting;
		this.#starting = undefined;
		if (starting !== undefined) {
			await Promise.allSettled([starting]);
		}
		const closeOnDispose = this.#closeOnDispose;
		this.#closeOnDispose = undefined;
		if (closeOnDispose !== undefined) {
			await closeOnDispose;
		}
		const handle = this.#handle;
		this.#handle = undefined;
		if (handle !== undefined) {
			await handle.close();
		}
	}
}
