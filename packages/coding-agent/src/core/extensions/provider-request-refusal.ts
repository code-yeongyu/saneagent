const PROVIDER_REQUEST_REFUSED = "ProviderRequestRefusedError";

/**
 * Thrown by a `before_provider_request` handler to refuse the request. The runner rethrows it instead of reporting the
 * throw and sending the request anyway, so the request never leaves and the turn ends with this error. An extension
 * that must hold every provider call to a policy (omo#10378's delegation allowlist) gates the final dispatch with it.
 * It is recognized by `name`, so an extension bundled with its own copy of this class refuses the same way.
 */
export class ProviderRequestRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = PROVIDER_REQUEST_REFUSED;
	}
}

export function isProviderRequestRefusal(error: unknown): error is Error {
	if (!(error instanceof Error)) return false;
	try {
		return error.name === PROVIDER_REQUEST_REFUSED;
	} catch {
		return false;
	}
}
