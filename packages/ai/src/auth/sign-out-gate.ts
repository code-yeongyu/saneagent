/** Scope of a provider-wide sign-out, and of a request that named no account. Account names cannot contain NUL. */
const WHOLE_PROVIDER = "\u0000provider";

/**
 * Which requests a running OAuth sign-out refuses and interrupts (senpi#5025). A sign-out of one account
 * covers requests resolved to that account and requests that named none: those use the provider's default
 * projection, which that sign-out may be rewriting. Requests resolved to another account are untouched.
 * A sign-out without an account covers every request of the provider.
 */
export class SignOutGate {
	private readonly running = new Map<string, Map<string, number>>();
	private readonly requests = new Map<string, Map<string, AbortController>>();

	refuses(providerId: string, slotName: string | undefined): boolean {
		const scopes = this.running.get(providerId);
		if (!scopes) return false;
		return slotName === undefined || scopes.has(WHOLE_PROVIDER) || scopes.has(slotName);
	}

	requestSignal(providerId: string, slotName: string | undefined): AbortSignal {
		let controllers = this.requests.get(providerId);
		if (!controllers) {
			controllers = new Map();
			this.requests.set(providerId, controllers);
		}
		const scope = slotName ?? WHOLE_PROVIDER;
		let controller = controllers.get(scope);
		if (!controller) {
			controller = new AbortController();
			controllers.set(scope, controller);
		}
		return controller.signal;
	}

	/** Refuse new covered requests and abort the active ones; pair every call with `end`. */
	begin(providerId: string, slotId: string | undefined): void {
		const scope = slotId ?? WHOLE_PROVIDER;
		let scopes = this.running.get(providerId);
		if (!scopes) {
			scopes = new Map();
			this.running.set(providerId, scopes);
		}
		scopes.set(scope, (scopes.get(scope) ?? 0) + 1);
		const controllers = this.requests.get(providerId);
		if (!controllers) return;
		for (const [requestScope, controller] of controllers) {
			if (slotId !== undefined && requestScope !== scope && requestScope !== WHOLE_PROVIDER) continue;
			controller.abort(new Error("Account signed out"));
			controllers.delete(requestScope);
		}
	}

	end(providerId: string, slotId: string | undefined): void {
		const scope = slotId ?? WHOLE_PROVIDER;
		const scopes = this.running.get(providerId);
		const remaining = (scopes?.get(scope) ?? 1) - 1;
		if (remaining > 0) scopes?.set(scope, remaining);
		else scopes?.delete(scope);
		if (scopes?.size === 0) this.running.delete(providerId);
	}
}
