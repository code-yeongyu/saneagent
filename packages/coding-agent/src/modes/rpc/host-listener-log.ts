import type { Server } from "node:net";
import { errorMessage } from "./host-supervisor-log.ts";

/**
 * A host listener that fails or closes outside shutdown leaves a process that keeps running its sessions but takes no
 * connection; nothing else in the host would ever say so (oh-my-openagent#14725). `address` is the listener's printable
 * socket address; `shuttingDown` reads the host's own shutdown flag at the moment of the event.
 */
export function logListenerLoss(listener: Server, address: string, shuttingDown: () => boolean): Server {
	listener.on("error", (cause) => {
		if (!shuttingDown()) process.stderr.write(`senpi rpc socket listener failed: ${errorMessage(cause)}\n`);
	});
	listener.on("close", () => {
		if (!shuttingDown()) process.stderr.write(`senpi rpc socket listener closed: ${address} accepts no connection\n`);
	});
	return listener;
}
