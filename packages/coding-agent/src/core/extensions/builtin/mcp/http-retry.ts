import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { mcpAbortableDelay, mcpElapsedClock, safeDelay } from "./wrap.ts";

export interface McpRetryClock {
	readonly sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
	readonly random: () => number;
	readonly now: () => number;
	readonly onRetry?: (attempt: number, reason: string) => void;
}

const RETRY_DELAYS_MS = [250, 1_000] as const;
const MAX_RETRY_AFTER_MS = 10_000;
const READ_ONLY_METHODS = new Set([
	"tools/list",
	"resources/list",
	"resources/templates/list",
	"prompts/list",
	"resources/read",
	"prompts/get",
	"server/discover",
	"ping",
	"completion/complete",
	"tasks/get",
	"tasks/list",
]);
const NOT_YET_RUN_STATUSES = new Set([408, 429, 503]);
const MAYBE_RAN_STATUSES = new Set([500, 502, 504]);
const CONNECT_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_CONNECT_TIMEOUT",
	"ConnectionRefused",
	"FailedToOpenSocket",
]);

export const defaultMcpRetryClock: McpRetryClock = {
	now: () => Date.now(),
	random: () => Math.random(),
	sleep: (ms, signal) => (signal === undefined ? safeDelay(ms) : mcpAbortableDelay(mcpElapsedClock, ms, signal)),
};

type RequestClass = "read-only" | "mutation" | "continuation";

/**
 * Retries an MCP POST only where the request provably did not run (spec: none normative; senpi D-34).
 * `tools/call`, task mutations and continuations are not idempotent, so after the request may have reached
 * the server they are never resent; read-only methods are.
 */
export function retryingMcpFetch(base: FetchLike, clock: McpRetryClock = defaultMcpRetryClock): FetchLike {
	return async (url, init) => {
		const requestClass = classifyRequest(init);
		if (requestClass === undefined) return base(url, init);
		for (let attempt = 0; ; attempt++) {
			const retryDelay = RETRY_DELAYS_MS[attempt];
			let response: Response;
			try {
				response = await base(url, init);
			} catch (error) {
				if (init?.signal?.aborted || retryDelay === undefined || !retriesFailure(requestClass, error)) throw error;
				await wait(clock, retryDelay, undefined, init?.signal, attempt, describeFailure(error));
				continue;
			}
			if (retryDelay === undefined || !retriesStatus(requestClass, response.status)) return response;
			const retryAfterMs = parseRetryAfter(response.headers.get("Retry-After"), clock.now());
			if (retryAfterMs !== undefined && retryAfterMs > MAX_RETRY_AFTER_MS) return response;
			await response.body?.cancel();
			await wait(clock, retryDelay, retryAfterMs, init?.signal, attempt, `HTTP ${response.status}`);
		}
	};
}

async function wait(
	clock: McpRetryClock,
	retryDelay: number,
	retryAfterMs: number | undefined,
	signal: AbortSignal | null | undefined,
	attempt: number,
	reason: string,
): Promise<void> {
	clock.onRetry?.(attempt + 1, reason);
	const jittered = Math.round(retryDelay * (0.8 + 0.4 * clock.random()));
	await clock.sleep(retryAfterMs ?? jittered, signal ?? undefined);
}

/** undefined: not an MCP POST this wrapper may resend (GET/DELETE streams, or a body it cannot replay). */
function classifyRequest(init: RequestInit | undefined): RequestClass | undefined {
	if ((init?.method ?? "GET").toUpperCase() !== "POST") return undefined;
	const headerMethod = new Headers(init?.headers).get("Mcp-Method");
	if (typeof init?.body !== "string") return undefined;
	let body: unknown;
	try {
		body = JSON.parse(init.body);
	} catch (error) {
		if (error instanceof SyntaxError) return "mutation";
		throw error;
	}
	if (Array.isArray(body) || typeof body !== "object" || body === null) return "mutation";
	const method = headerMethod ?? ("method" in body && typeof body.method === "string" ? body.method : undefined);
	if (method === undefined) return "mutation";
	if (isContinuation(body)) return "continuation";
	return READ_ONLY_METHODS.has(method) ? "read-only" : "mutation";
}

function isContinuation(body: object): boolean {
	const params = "params" in body ? body.params : undefined;
	return typeof params === "object" && params !== null && ("inputResponses" in params || "requestState" in params);
}

function retriesStatus(requestClass: RequestClass, status: number): boolean {
	if (NOT_YET_RUN_STATUSES.has(status)) return requestClass !== "continuation";
	return MAYBE_RAN_STATUSES.has(status) && requestClass === "read-only";
}

function retriesFailure(requestClass: RequestClass, error: unknown): boolean {
	return isConnectError(error) || requestClass === "read-only";
}

function isConnectError(error: unknown): boolean {
	return errorCodes(error).some((code) => CONNECT_ERROR_CODES.has(code) || /^ERR_(TLS|SSL)_/.test(code));
}

function errorCodes(error: unknown, depth = 0): string[] {
	if (typeof error !== "object" || error === null || depth > 3) return [];
	const codes: string[] = [];
	if ("code" in error && typeof error.code === "string") codes.push(error.code);
	if ("cause" in error) codes.push(...errorCodes(error.cause, depth + 1));
	if ("errors" in error && Array.isArray(error.errors)) {
		for (const nested of error.errors) codes.push(...errorCodes(nested, depth + 1));
	}
	return codes;
}

function describeFailure(error: unknown): string {
	return errorCodes(error)[0] ?? (error instanceof Error ? error.name : "network error");
}

function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
	if (value === null) return undefined;
	const trimmed = value.trim();
	if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
	const at = Date.parse(trimmed);
	return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}
