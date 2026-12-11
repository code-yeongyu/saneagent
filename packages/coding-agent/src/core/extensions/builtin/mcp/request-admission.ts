import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { errorMessage } from "./transport-spec.ts";

const JSON_RPC_INVALID_REQUEST = -32600;

type RequestId = string | number;
type MessageHandler = NonNullable<Transport["onmessage"]>;
type Send = Transport["send"];

const requestIdOf = (message: JSONRPCMessage): RequestId | undefined =>
	"method" in message && "id" in message ? message.id : undefined;
const answeredIdOf = (message: JSONRPCMessage): RequestId | undefined =>
	"result" in message && "id" in message ? message.id : undefined;

function refusal(id: RequestId, error: unknown): JSONRPCMessage {
	return { jsonrpc: "2.0", id, error: { code: JSON_RPC_INVALID_REQUEST, message: errorMessage(error) } };
}

/**
 * Turns `property` of `transport` into one that always reads as `gate(current)`: whatever is assigned later (the
 * client's handler, a transport adapter swapping in its own and restoring a value it read earlier) stays behind the
 * gate. A gated value assigned back is recognized and unwrapped, so the gate is never stacked onto itself.
 */
function keepGated<T extends object>(
	transport: Transport,
	property: "send" | "onmessage",
	initial: T | undefined,
	gate: (inner: T) => T,
	bindToTransport: (value: T) => T,
): void {
	const gated = new WeakMap<T, T>();
	const inner = new WeakMap<T, T>();
	const wrap = (value: T): T => {
		const known = gated.get(value);
		if (known !== undefined) return known;
		// Called as `transport[property](...)` would be: a class method (the SDK transport's own `send`) needs its `this`.
		const wrapped = gate(bindToTransport(value));
		gated.set(value, wrapped);
		inner.set(wrapped, value);
		return wrapped;
	};
	let current = initial;
	Object.defineProperty(transport, property, {
		configurable: true,
		enumerable: true,
		get: () => (current === undefined ? undefined : wrap(current)),
		set: (next: T | undefined) => {
			current = next === undefined ? undefined : (inner.get(next) ?? next);
		},
	});
}

/**
 * Every request that crosses `transport`, in either direction, first awaits `admit`, whatever its method or sender:
 * a request the client sends (any SDK helper, `request()` itself, a connection-owned stream such as
 * `subscriptions/listen`) is refused and never sent, a request the server sends (`elicitation/create`,
 * `sampling/createMessage`, `roots/list`, `ping`, ...) is answered with an error and reaches no handler, and an answer
 * to a server request that a refusal overtook is replaced by that error. Notifications pass unchanged.
 *
 * The gate sits on the transport the client is connected to, which every one of those messages crosses, so a method
 * added to either side later is gated too, and it stays on `send` and `onmessage` whatever is assigned to them later.
 */
export function admitEveryRequest(transport: Transport, admit: () => Promise<void>): void {
	const sendRaw: Send = transport.send.bind(transport);
	keepGated<Send>(
		transport,
		"send",
		transport.send,
		(send) => async (message, options) => {
			if (requestIdOf(message) !== undefined) await admit();
			const answered = answeredIdOf(message);
			if (answered !== undefined) {
				const refused = await admit().then(
					() => undefined,
					(error: unknown) => refusal(answered, error),
				);
				if (refused !== undefined) return send(refused, options);
			}
			return send(message, options);
		},
		(send) => send.bind(transport),
	);
	const refuse = (id: RequestId, error: unknown): void => {
		sendRaw(refusal(id, error)).catch((sendError: unknown) =>
			transport.onerror?.(sendError instanceof Error ? sendError : new Error(errorMessage(sendError))),
		);
	};
	keepGated<MessageHandler>(
		transport,
		"onmessage",
		transport.onmessage,
		(deliver) => (message, extra) => {
			const id = requestIdOf(message);
			if (id === undefined) {
				deliver(message, extra);
				return;
			}
			void admit().then(
				() => deliver(message, extra),
				(error: unknown) => refuse(id, error),
			);
		},
		(deliver) => deliver.bind(transport),
	);
}
