import { compactSubscribe } from "./compact-subscribe-admission.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { answerSubscribeSessions, answerUnsubscribeSessions } from "./session-status-commands.ts";

/** `subscribe_sessions`: the snapshot answer is queued on the connection before the subscription goes live. */
export function routeSubscribe(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "subscribe_sessions" }>,
): Promise<RpcResponse | undefined> | RpcResponse | undefined {
	if (host.admissions && command.admissionId !== undefined) return compactSubscribe(host, command);
	const connection = host.writer.currentConnection();
	const { answer, activate } = answerSubscribeSessions(command, connection, host.writer.status);
	// On a socket host the response is enqueued HERE, ahead of activation: a delta published
	// while this dispatch awaited the route queues behind the snapshot it belongs after.
	if (activate !== undefined && connection !== undefined) {
		const enqueue = async () => {
			// Two hops: the response must be enqueued onto the actor's FIFO before the
			// subscription goes live, so a delta published between registration and here
			// always lands behind the snapshot answer it follows.
			await host.writer.enqueueControl(answer, connection);
			await new Promise<void>((resolve) => queueMicrotask(resolve));
			try {
				// A connection that closed while this subscribe awaited dispatch already ran dropConnection,
				// before this pending entry existed; drop it here or it holds deltas for the life of the host.
				if (host.writer.hasConnection(connection)) host.writer.status.activate(activate);
				else host.writer.status.unsubscribe(connection, activate);
			} catch (cause) {
				process.stderr.write(`senpi rpc subscription activation failed: ${String(cause)}\n`);
			}
		};
		void enqueue().catch((cause: unknown) => {
			host.writer.status.unsubscribe(connection, activate);
			process.stderr.write(`senpi rpc subscribe answer could not be delivered: ${String(cause)}\n`);
		});
		return undefined;
	}
	return answer;
}

/** `unsubscribe_sessions`: the connection's subscription record goes with an accepted answer. */
export function routeUnsubscribe(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "unsubscribe_sessions" }>,
): RpcResponse {
	const peer = host.writer.currentConnection();
	const answer = answerUnsubscribeSessions(command, peer, host.writer.status);
	if (answer.success && peer !== undefined) host.writer.unregisterSubscription(peer, command.subscriptionId);
	return answer;
}
