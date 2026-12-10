import { googleInteractionsApi } from "../api/google-interactions.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import type { GooglePerUserQuotaClient } from "../auth/oauth/google-per-user-quota.ts";
import { loadGooglePerUserQuotaOAuth } from "../auth/oauth/load.ts";
import type { SecretStore } from "../auth/secret-store.ts";
import { createProvider, type Provider } from "../models.ts";
import { GOOGLE_PER_USER_QUOTA_BASE_URL, googlePerUserQuotaModels } from "./google-per-user-quota.models.ts";

export type { GooglePerUserQuotaClient };

export const GOOGLE_PER_USER_QUOTA_PROVIDER_ID = "google-per-user-quota";

export interface GooglePerUserQuotaProviderOptions {
	/** The host app's own Google "Desktop app" client, approved by Google; senpi ships none. */
	client: GooglePerUserQuotaClient;
	/** OS keyring backing for the tokens and the DPoP key. */
	secretStore: SecretStore;
	/** \`<product>/<version>\` of the host app, sent on every model request. */
	userAgent: string;
}

/**
 * Google per-user quota provider (Google AI Ultra plan). Not part of \`builtinProviders()\`: Google approves each
 * app's client separately, so a host app registers this provider itself with its own client.
 */
export function googlePerUserQuotaProvider(
	options: GooglePerUserQuotaProviderOptions,
): Provider<"google-interactions"> {
	const flowOptions = { client: options.client, secretStore: options.secretStore };
	const oauth = lazyOAuth({
		name: "Google AI Ultra plan",
		isSubscription: true,
		loginLabel: "Sign in with Google (AI Ultra plan)",
		load: () => loadGooglePerUserQuotaOAuth(flowOptions),
	});
	return createProvider<"google-interactions">({
		id: GOOGLE_PER_USER_QUOTA_PROVIDER_ID,
		name: "Google AI Ultra plan",
		baseUrl: GOOGLE_PER_USER_QUOTA_BASE_URL,
		auth: {
			oauth: {
				...oauth,
				// Sign-out removes the keyring entry; \`lazyOAuth\` forwards only login, refresh and toAuth.
				revoke: async (credential, revokeOptions) =>
					(await loadGooglePerUserQuotaOAuth(flowOptions)).revoke?.(credential, revokeOptions) ?? {
						status: "remote_revocation_unconfirmed",
					},
			},
		},
		models: googlePerUserQuotaModels(options.userAgent),
		api: { "google-interactions": googleInteractionsApi() },
	});
}
