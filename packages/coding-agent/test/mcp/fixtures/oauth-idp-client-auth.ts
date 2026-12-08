// Token-endpoint client authentication of the fixture identity provider (`--require-client-secret-*`).
import type { IdpOptions } from "./oauth-idp-options.ts";

export function presentedClientAuth(
	params: URLSearchParams,
	authorization: string | undefined,
): "client_secret_basic" | "client_secret_post" | undefined {
	if (authorization?.startsWith("Basic ")) return "client_secret_basic";
	return params.has("client_secret") ? "client_secret_post" : undefined;
}

export function clientAuthAccepted(
	required: IdpOptions["clientSecret"],
	params: URLSearchParams,
	authorization: string | undefined,
): boolean {
	if (required === undefined) return true;
	if (required.method === "client_secret_post") {
		return params.get("client_id") === required.id && params.get("client_secret") === required.secret;
	}
	const basic = `Basic ${Buffer.from(`${required.id}:${required.secret}`).toString("base64")}`;
	return authorization === basic && !params.has("client_secret");
}
