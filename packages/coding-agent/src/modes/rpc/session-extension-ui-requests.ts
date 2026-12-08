import type { RpcRemoteOrigin } from "./remote-origin.ts";
import type { UiRequestChange } from "./snapshot-types.ts";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "./rpc-types.ts";

type PendingRequest = {
	resolve: (value: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
	frame?: RpcExtensionUIRequest;
};

type DialogBinding = {
	readonly dialogs: SessionExtensionUiRequests;
	readonly grantRequests: ReadonlyMap<string, string | undefined>;
};

class SessionDialogRequests {
	private readonly bindings = new Set<DialogBinding>();

	register(binding: DialogBinding): () => void {
		this.bindings.add(binding);
		return () => {
			this.bindings.delete(binding);
		};
	}

	snapshot(): RpcExtensionUIRequest[] {
		return [...this.bindings].flatMap(({ dialogs }) => dialogs.snapshot());
	}

	find(id: string): DialogBinding | undefined {
		for (const binding of this.bindings) {
			if (binding.dialogs.has(id)) return binding;
		}
		return undefined;
	}
}

export const sessionDialogRequests = new WeakMap<object, SessionDialogRequests>();

export function registerSessionDialogBinding(session: object, binding: DialogBinding): () => void {
	let requests = sessionDialogRequests.get(session);
	if (!requests) {
		requests = new SessionDialogRequests();
		sessionDialogRequests.set(session, requests);
	}
	return requests.register(binding);
}

/** Binding-owned request lifecycle; the session index exposes the live tables without copying requests. */
export class SessionExtensionUiRequests {
	private readonly pending = new Map<string, PendingRequest>();
	private readonly claimed = new Set<string>();
	private readonly changed: ((change?: UiRequestChange) => void) | undefined;
	constructor(changed?: (change?: UiRequestChange) => void) {
		this.changed = changed;
	}

	set(id: string, request: PendingRequest): void {
		this.pending.set(id, request);
		this.changed?.(
			request.frame
				? { type: "ui_request_pending", uiRequestId: id, method: request.frame.method, request: request.frame }
				: undefined,
		);
	}

	delete(id: string): void {
		if (this.pending.delete(id))
			this.changed?.({ type: "ui_request_settled", uiRequestId: id, disposition: "cancelled" });
	}

	has(id: string): boolean {
		return this.pending.has(id);
	}

	snapshot(): RpcExtensionUIRequest[] {
		return [...this.pending.values()].flatMap((request) => (request.frame ? [request.frame] : []));
	}

	/**
	 * The first answer wins: it claims the request before `beforeAnswer` runs, so an answer that arrives while
	 * `beforeAnswer` runs finds the request claimed and settles nothing. A claim whose `beforeAnswer` throws is
	 * released and the request stays pending. The request stays listed in `snapshot()` until it settles.
	 */
	resolve(response: RpcExtensionUIResponse, beforeAnswer?: () => void, answeredBy?: RpcRemoteOrigin): boolean {
		const request = this.pending.get(response.id);
		if (!request || this.claimed.has(response.id)) return false;
		this.claimed.add(response.id);
		try {
			beforeAnswer?.();
		} finally {
			this.claimed.delete(response.id);
		}
		// A cancel or close that ran inside `beforeAnswer` settled the request first.
		if (this.pending.get(response.id) !== request) return false;
		this.pending.delete(response.id);
		const answered = !("cancelled" in response);
		this.changed?.({
			type: "ui_request_settled",
			uiRequestId: response.id,
			disposition: answered ? "answered" : "cancelled",
			...(answered && answeredBy !== undefined ? { answeredBy } : {}),
		});
		request.resolve(response);
		return true;
	}

	cancelAll(): void {
		for (const [id, request] of this.pending) {
			this.delete(id);
			request.resolve({ type: "extension_ui_response", id, cancelled: true });
		}
	}

	close(): void {
		for (const [id, request] of this.pending) {
			this.delete(id);
			request.reject(new Error("Extension UI request cancelled: session closed"));
		}
	}
}
