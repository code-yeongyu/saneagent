import type { ExtensionRpcRequestContext } from "./rpc-context.ts";
import type { Extension } from "./types.ts";

export class ExtensionRpcRequestNotFoundError extends Error {
	constructor(name: string) {
		super(`Unknown extension RPC request: ${name}`);
		this.name = "ExtensionRpcRequestNotFoundError";
	}
}

export type ObservableReadRefusal = "unknown_observable_request" | "ambiguous_observable_request";

export class ObservableReadError extends Error {
	readonly code: ObservableReadRefusal;

	constructor(code: ObservableReadRefusal, name: string) {
		super(
			code === "unknown_observable_request"
				? `No extension answers ${name} as an observable read`
				: `${name} answers for one session; name the session to read it`,
		);
		this.code = code;
		this.name = "ObservableReadError";
	}
}

export async function requestExtensionRpc(
	extensions: readonly Extension[],
	name: string,
	data: unknown,
	context: ExtensionRpcRequestContext | undefined,
	assertActive: () => void,
): Promise<unknown> {
	assertActive();
	const normalizedName = name.trim();
	if (normalizedName.length === 0) throw new Error("Extension RPC request name must not be empty");
	const matches = extensions.flatMap((extension) => {
		const handler = extension.rpcHandlers?.get(normalizedName);
		return handler === undefined ? [] : [handler];
	});
	if (matches.length === 0) throw new ExtensionRpcRequestNotFoundError(normalizedName);
	if (matches.length > 1) throw new Error(`Multiple extension RPC request handlers registered: ${normalizedName}`);
	const invoke = () => matches[0]?.(data, context);
	const result = await (context === undefined ? invoke() : context.admit(invoke));
	assertActive();
	return context === undefined ? result : context.admit(() => result);
}

/**
 * An observing read of extension state (senpi#7107): it reaches only a handler its extension registered with
 * `observe`, and calls it with no request context whatever the caller holds, so the handler gets no owner and no
 * `admit` to start an effect with. A handler that is not observable answers exactly like an unknown name, so the read
 * cannot be used to find the handlers only `extension_request` reaches. `sessionNamed` is false when the host chose the
 * session; a `"session"`-scoped answer is then refused instead of being given for a session the caller did not pick.
 */
export async function readObservableExtensionState(
	extensions: readonly Extension[],
	request: { readonly name: string; readonly data: unknown; readonly sessionNamed: boolean },
	assertActive: () => void,
): Promise<unknown> {
	assertActive();
	const name = request.name.trim();
	const matches = extensions.flatMap((extension) => {
		const scope = extension.rpcObserveScopes?.get(name);
		const handler = extension.rpcHandlers?.get(name);
		return scope === undefined || handler === undefined ? [] : [{ scope, handler }];
	});
	const [match, ...others] = matches;
	if (match === undefined) throw new ObservableReadError("unknown_observable_request", name);
	if (others.length > 0) throw new Error(`Multiple extension RPC request handlers registered: ${name}`);
	if (match.scope === "session" && !request.sessionNamed)
		throw new ObservableReadError("ambiguous_observable_request", name);
	const result = await match.handler(request.data, undefined);
	assertActive();
	return result;
}
