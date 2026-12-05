/**
 * Loopback OAuth redirect handler shared by the browser sign-in flows.
 *
 * NOTE: This module uses node:http. It is only reachable through the lazily
 * loaded OAuth flow modules, never from browser-facing entry points.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { OAuthAuthorizationError } from "../../utils/oauth-authorization-error.ts";
import { oauthErrorHtml, oauthSuccessHtml } from "../../utils/oauth-page.ts";
import type { ProviderAuthInteraction } from "../types.ts";

export interface OAuthCallbackServerOptions<T> {
	/** Provider name used on the browser page, for example `OpenAI`. */
	providerName: string;
	/** Address to listen on. */
	host: string;
	/** Port to listen on; `0` picks a free port. */
	port: number;
	path: string;
	/** Host in `redirectUri` when it differs from `host`, for example `localhost`. */
	redirectHost?: string;
	/** Expected `state` parameter. Omit when the provider does not send one. */
	state?: string;
	/**
	 * Path a newer login on this machine requests to take the port over (Codex CLI's `/cancel`). The
	 * listener stops waiting for the browser and frees the port; its login keeps the paste prompt.
	 */
	cancelPath?: string;
	/**
	 * Finishes the sign-in with the received code before the browser page is sent, so the page can
	 * show exchange failures. Pass `async (code) => code` to exchange the code later.
	 */
	complete: (code: string) => Promise<T>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface OAuthCallbackServer<T> {
	redirectUri: string;
	/**
	 * Resolves with the result of `complete`, or `undefined` after `cancel()`. Rejects when the provider
	 * redirects with an error, `complete` fails, the signal aborts, or the timeout elapses.
	 */
	wait(): Promise<T | undefined>;
	/** Stop waiting for the browser unless a callback is already being completed. */
	cancel(): void;
	close(): void;
}

/**
 * Header a newer login on this machine sends with its takeover request. A web page cannot send it:
 * a custom header on a cross-origin request needs a CORS preflight this server never approves, and a
 * plain GET (an `<img>` tag) or form POST cannot carry it. Requests that carry `Origin` came from a
 * page and are refused outright (senpi#3623 review).
 */
export const OAUTH_CANCEL_HEADER = "x-oauth-callback-cancel";

function isLocalCancelRequest(request: IncomingMessage): boolean {
	return (
		request.method === "POST" && request.headers[OAUTH_CANCEL_HEADER] === "1" && request.headers.origin === undefined
	);
}

function sendPage(response: ServerResponse, status: number, html: string): void {
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
	response.end(html);
}

export async function startOAuthCallbackServer<T>(
	options: OAuthCallbackServerOptions<T>,
): Promise<OAuthCallbackServer<T>> {
	const { providerName, signal } = options;
	if (signal?.aborted) throw new Error("Login cancelled");

	let resolveWait: (value: T | undefined) => void = () => {};
	let rejectWait: (error: Error) => void = () => {};
	const waitPromise = new Promise<T | undefined>((resolve, reject) => {
		resolveWait = resolve;
		rejectWait = reject;
	});
	// A cancelled or closed wait may never be observed.
	waitPromise.catch(() => undefined);

	let claimed = false;
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => finish({ error: new Error("Login cancelled") });
	const finish = (result: { value: T | undefined } | { error: Error }): void => {
		if (settled) return;
		settled = true;
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if ("error" in result) rejectWait(result.error);
		else resolveWait(result.value);
	};

	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (options.cancelPath !== undefined && url.pathname === options.cancelPath) {
				if (!isLocalCancelRequest(request)) {
					sendPage(response, 403, oauthErrorHtml("Not allowed."));
					return;
				}
				sendPage(response, 200, oauthErrorHtml("This sign-in was replaced by a newer one."));
				if (!claimed) {
					finish({ value: undefined });
					server.close();
				}
				return;
			}
			if (request.method !== "GET" || url.pathname !== options.path) {
				sendPage(response, 404, oauthErrorHtml("Callback route not found."));
				return;
			}
			if (options.state !== undefined && url.searchParams.get("state") !== options.state) {
				sendPage(
					response,
					400,
					oauthErrorHtml(
						"State mismatch.",
						"This page belongs to a different sign-in than the one listening here. Copy this page's address and paste it into the session that is waiting for it, or start the sign-in again.",
					),
				);
				return;
			}
			if (claimed || settled) {
				sendPage(response, 409, oauthErrorHtml("This sign-in has already been handled."));
				return;
			}
			if (url.searchParams.get("error")) {
				const refusal = new OAuthAuthorizationError(providerName, url.searchParams);
				sendPage(response, 400, oauthErrorHtml(`${providerName} authorization failed.`, refusal.message));
				finish({ error: refusal });
				return;
			}
			const code = url.searchParams.get("code");
			if (!code) {
				sendPage(response, 400, oauthErrorHtml("Missing authorization code."));
				return;
			}
			claimed = true;
			try {
				const value = await options.complete(code);
				sendPage(response, 200, oauthSuccessHtml(`Signed in to ${providerName}. You may now close this page.`));
				finish({ value });
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				sendPage(response, 502, oauthErrorHtml(`${providerName} sign-in failed.`, failure.message));
				finish({ error: failure });
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("OAuth callback server did not bind to TCP");
	}

	server.on("error", (error) => finish({ error }));
	signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutMs !== undefined) {
		timer = setTimeout(() => finish({ error: new Error(`${providerName} sign-in timed out`) }), options.timeoutMs);
	}
	const redirectHost = options.redirectHost ?? options.host;
	return {
		redirectUri: `http://${redirectHost.includes(":") ? `[${redirectHost}]` : redirectHost}:${address.port}${options.path}`,
		wait: () => waitPromise,
		cancel: () => {
			if (!claimed) finish({ value: undefined });
		},
		close: () => {
			finish({ error: new Error("OAuth callback server closed") });
			server.close();
		},
	};
}

/**
 * Wait for the browser callback, or for the user to paste the code or redirect URL when the browser
 * cannot reach the loopback server (for example over SSH). Without a callback server only the manual
 * prompt is used.
 */
export async function waitForCallbackOrManualInput<T>(
	interaction: ProviderAuthInteraction,
	callback: OAuthCallbackServer<T> | undefined,
	prompt: { message: string; placeholder: string },
): Promise<{ type: "callback"; value: T } | { type: "manual"; input: string }> {
	const manualAbort = new AbortController();
	let manualError: Error | undefined;
	const manual = interaction
		.prompt({ type: "manual_code", ...prompt, signal: manualAbort.signal })
		.then((input) => {
			callback?.cancel();
			return input;
		})
		.catch((error: unknown) => {
			manualError = error instanceof Error ? error : new Error(String(error));
			callback?.cancel();
			return undefined;
		});
	try {
		const value = await callback?.wait();
		if (manualError) throw manualError;
		if (value !== undefined) return { type: "callback", value };
		const input = await manual;
		if (manualError) throw manualError;
		return { type: "manual", input: input ?? "" };
	} finally {
		manualAbort.abort();
	}
}
