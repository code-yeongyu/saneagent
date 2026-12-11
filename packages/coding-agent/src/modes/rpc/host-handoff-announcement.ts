/**
 * The handoff announcement of one host generation (senpi#2285, senpi#3816 review). The sealed internal hop
 * authenticates before the host can register a connection, so a connection that reached the listener before the drain
 * began can finish authenticating after the announcement was broadcast, and a hop whose public client connected to
 * the supervisor before the drain can reach the listener after it (senpi#5188). Each still gets that one record, then a
 * clean close; a connection whose client arrived after the drain began is refused as before.
 */
import type { Duplex } from "node:stream";
import type { RpcHostSupersededEvent } from "./rpc-host-lifecycle-types.ts";

export class HandoffAnnouncement {
	private record: Promise<RpcHostSupersededEvent | undefined> | undefined;

	/** Builds the record once the successor is known; undefined (logged) when the endpoint could not be checked. */
	begin(
		superseded: Promise<boolean>,
		identity: { readonly instanceId: string; readonly generation: number },
		publicSocket: string,
		log: (message: string) => void,
	): Promise<RpcHostSupersededEvent | undefined> {
		this.record = superseded.then(
			(replaced): RpcHostSupersededEvent => ({
				type: "host_superseded",
				...identity,
				successor: replaced ? { socket: publicSocket } : null,
			}),
			(cause: unknown) => {
				log(`handoff announcement failed: ${String(cause)}`);
				return undefined;
			},
		);
		return this.record;
	}

	/** Takes a connection that finished authenticating during the drain; false when it must be refused instead. */
	deliverLate(stream: Duplex, arrivedBeforeDrain: boolean): boolean {
		const record = this.record;
		if (!arrivedBeforeDrain || record === undefined) return false;
		void record.then((announced) => {
			if (announced === undefined) {
				stream.destroy();
				return;
			}
			stream.end(`${JSON.stringify(announced)}\n`);
			// Read to the peer's FIN, or the stream never learns the peer left and holds its socket (omo#14725).
			stream.resume();
		});
		return true;
	}
}
