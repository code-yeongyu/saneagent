import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { safeTimer } from "../wrap.ts";

// Optional OAuth response fields some servers send as `null` or `""` instead of omitting them. The SDK's
// schemas reject `null` (refresh_token, client_secret, ...) and coerce `expires_in: null` to 0, which would
// store an already-expired token, so they are dropped before the SDK parses the body.
const OPTIONAL_OAUTH_FIELDS = new Set([
	"expires_in",
	"refresh_token",
	"scope",
	"id_token",
	"client_secret",
	"client_secret_expires_at",
	"client_id_issued_at",
	"registration_access_token",
	"registration_client_uri",
]);

function withoutAbsentOptionalFields(body: unknown): unknown {
	if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
	let changed = false;
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(body)) {
		if (OPTIONAL_OAUTH_FIELDS.has(key) && (value === null || value === "")) {
			changed = true;
			continue;
		}
		next[key] = value;
	}
	return changed ? next : body;
}

/** Every authorization-server request ends within this bound, so an unresponsive server cannot hold the refresh lock. */
export const OAUTH_REQUEST_TIMEOUT_MS = 15_000;

const NO_ASYNC_ERRORS = { logger: { error: () => undefined } };

export function oauthFetch(
	base: FetchLike = (input, init) => fetch(input, init),
	{ timeoutMs = OAUTH_REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): FetchLike {
	return async (input, init) => {
		const bound = new AbortController();
		const timer = safeTimer(
			"auth.oauth-fetch.timeout",
			timeoutMs,
			() =>
				bound.abort(
					new Error(
						`MCP OAuth request to ${new URL(input instanceof Request ? input.url : String(input)).origin} timed out after ${timeoutMs / 1000} s`,
					),
				),
			NO_ASYNC_ERRORS,
		);
		const signal = init?.signal ? AbortSignal.any([init.signal, bound.signal]) : bound.signal;
		try {
			const response = await base(input, { ...init, signal });
			// The body is read inside the bound too: a server that sends headers and then stalls is unresponsive as well.
			const text = await response.text();
			if (!(response.headers.get("content-type") ?? "").includes("application/json"))
				return new Response(text.length === 0 ? null : text, response);
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				return new Response(text, response);
			}
			const normalized = withoutAbsentOptionalFields(body);
			return new Response(normalized === body ? text : JSON.stringify(normalized), response);
		} finally {
			clearTimeout(timer);
		}
	};
}
