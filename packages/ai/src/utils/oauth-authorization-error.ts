/** Printable ASCII, one line, bounded: the redirect's query values come from whoever requested the loopback URL. */
function boundedText(value: string): string {
	return value
		.replace(/[^\x20-\x7e]+/g, " ")
		.trim()
		.slice(0, 300);
}

/**
 * The authorization server redirected back with an RFC 6749 section 4.1.2.1 error instead of a code, for example
 * `access_denied` with `account_on_hold`. Raised only for a redirect whose `state` matched the pending login.
 */
export class OAuthAuthorizationError extends Error {
	readonly error: string;
	readonly errorDescription?: string;
	readonly errorUri?: string;

	constructor(providerName: string, params: URLSearchParams) {
		const error = boundedText(params.get("error") ?? "") || "unknown_error";
		const errorDescription = boundedText(params.get("error_description") ?? "") || undefined;
		const errorUri = boundedText(params.get("error_uri") ?? "") || undefined;
		super(`${providerName} authorization failed (${error}${errorDescription ? `: ${errorDescription}` : ""})`);
		this.name = "OAuthAuthorizationError";
		this.error = error;
		this.errorDescription = errorDescription;
		this.errorUri = errorUri;
	}
}
