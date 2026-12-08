/**
 * Loopback callback for Sign in with ChatGPT (SIWC): the listener, the callback/paste parsing, and the
 * errors a callback can raise. The dynamic client accepts any loopback port, so 1455 is only a first choice:
 * an occupied port falls back to an OS-assigned one, and the authorize URL must name the port actually bound.
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { OAuthAuthorizationError } from "../../utils/oauth-authorization-error.ts";
import { oauthErrorHtml, oauthSuccessHtml } from "../../utils/oauth-page.ts";
import { getProviderEnvValue } from "../../utils/provider-env.ts";

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
/**
 * Operators (and tests) pick the first port to try; `0` lets the OS choose. Same boundary as the Codex
 * flow's `PI_CHATGPT_OAUTH_CALLBACK_PORTS`, so no test-only option rides on the login API.
 */
const CALLBACK_PORT_ENV = "PI_OPENAI_CHATGPT_OAUTH_CALLBACK_PORT";
export const DEFAULT_REDIRECT_URI = `http://${CALLBACK_HOST}:${CALLBACK_PORT}${CALLBACK_PATH}`;

export type AuthorizationResult = {
	code: string;
	clientId: string;
};

export type CallbackServer = {
	server: Server;
	result: Promise<AuthorizationResult>;
	redirectUri: string;
};

export type OpenAIReauthorizationCode = "invalid_account" | "client_mismatch" | "subject_mismatch";

export class OpenAIReauthorizationError extends Error {
	readonly code: OpenAIReauthorizationCode;

	constructor(code: OpenAIReauthorizationCode) {
		super(
			code === "invalid_account"
				? "The selected ChatGPT account needs an issued client ID and verified subject"
				: code === "client_mismatch"
					? "ChatGPT reauthorization returned a different client ID"
					: "ChatGPT reauthorization returned a different account",
		);
		this.name = "OpenAIReauthorizationError";
		this.code = code;
	}
}

export class OpenAIConsentDeclinedError extends Error {
	readonly code = "consent_declined";

	constructor() {
		super("ChatGPT consent declined");
		this.name = "OpenAIConsentDeclinedError";
	}
}

function configuredCallbackPort(): number {
	const raw = getProviderEnvValue(CALLBACK_PORT_ENV)?.trim();
	if (raw === undefined || !/^\d+$/.test(raw)) return CALLBACK_PORT;
	const port = Number(raw);
	return port <= 65535 ? port : CALLBACK_PORT;
}

/**
 * `savedClientId` is the issued client of the saved account being reauthorized (a plan-usage consent re-run
 * is one): a callback naming another client is refused, and an omitted one means that client.
 */
function authorizationResultFromCallback(url: URL, expectedState: string, savedClientId?: string): AuthorizationResult {
	const state = url.searchParams.get("state");
	if (!state) throw new Error("Missing OAuth state");
	if (state !== expectedState) throw new Error("OAuth state mismatch");
	const error = url.searchParams.get("error");
	if (error === "access_denied") throw new OpenAIConsentDeclinedError();
	if (error) throw new OAuthAuthorizationError("ChatGPT", url.searchParams);
	const code = url.searchParams.get("code");
	if (!code) throw new Error("Missing authorization code");
	const suppliedClientId = url.searchParams.get("client_id");
	if (savedClientId !== undefined && suppliedClientId !== null && suppliedClientId !== savedClientId) {
		throw new OpenAIReauthorizationError("client_mismatch");
	}
	const clientId = savedClientId ?? suppliedClientId?.trim();
	if (!clientId) throw new Error("OpenAI OAuth registration callback did not contain an issued client ID");
	return { code, clientId };
}

export function authorizationResultFromManualInput(
	input: string,
	expectedState: string,
	redirectUri: string,
	savedClientId?: string,
): AuthorizationResult {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error("Paste the full callback URL from the browser");
	}
	const expected = new URL(redirectUri);
	if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
		throw new Error(`The pasted callback URL must start with ${redirectUri}`);
	}
	return authorizationResultFromCallback(url, expectedState, savedClientId);
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
	response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
	response.end(body);
}

export function startCallbackServer(expectedState: string, savedClientId?: string): Promise<CallbackServer> {
	return new Promise((resolve, reject) => {
		let redirectUri = DEFAULT_REDIRECT_URI;
		let resolveResult!: (result: AuthorizationResult) => void;
		let rejectResult!: (error: Error) => void;
		const result = new Promise<AuthorizationResult>((resolveAuthorization, rejectAuthorization) => {
			resolveResult = resolveAuthorization;
			rejectResult = rejectAuthorization;
		});

		const server = createServer((request, response) => {
			try {
				const url = new URL(request.url || "", redirectUri);
				if (url.pathname !== CALLBACK_PATH) {
					sendHtml(response, 404, oauthErrorHtml("Callback route not found."));
					return;
				}

				let authorizationResult: AuthorizationResult;
				try {
					authorizationResult = authorizationResultFromCallback(url, expectedState, savedClientId);
				} catch (error) {
					const message = error instanceof Error ? error.message : "Invalid callback";
					sendHtml(response, 400, oauthErrorHtml(message));
					// A callback carrying this attempt's state settles it, the same as a pasted one; an
					// unrelated callback (another attempt, a stray request) must not stop the pending login.
					if (url.searchParams.get("state") === expectedState) {
						rejectResult(error instanceof Error ? error : new Error(message));
					}
					return;
				}

				sendHtml(response, 200, oauthSuccessHtml("ChatGPT authentication completed. You can close this window."));
				resolveResult(authorizationResult);
			} catch {
				sendHtml(response, 500, oauthErrorHtml("Internal error while processing the callback."));
			}
		});

		const onListening = () => {
			server.removeListener("error", onBindError);
			server.removeListener("error", reject);
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close();
				reject(new Error("OpenAI OAuth callback server did not bind to TCP"));
				return;
			}
			redirectUri = `http://${CALLBACK_HOST}:${address.port}${CALLBACK_PATH}`;
			server.on("error", rejectResult);
			resolve({ server, result, redirectUri });
		};
		const onBindError = (error: NodeJS.ErrnoException) => {
			server.removeListener("listening", onListening);
			if (error.code !== "EADDRINUSE") {
				reject(error);
				return;
			}
			server.once("error", reject);
			server.listen(0, CALLBACK_HOST, onListening);
		};
		server.once("error", onBindError);
		server.listen(configuredCallbackPort(), CALLBACK_HOST, onListening);
	});
}
