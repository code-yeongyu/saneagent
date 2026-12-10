/**
 * Google per-user quota provider (Google AI Ultra plan), off by default (senpi#8485).
 *
 * senpi ships no Google client: Google approves each app's own "Desktop app" client. The provider is registered
 * only when the host app turns it on and supplies its client, through the brand-prefixed environment
 * (`<PREFIX>GOOGLE_PER_USER_QUOTA=1`, `..._CLIENT_ID`, `..._CLIENT_SECRET`). Otherwise nothing is registered or
 * listed. Model requests carry `<product>/<version>` of the running brand as their User-Agent, or the exact value of
 * `..._USER_AGENT` when the host app sets it.
 */

import { type SecretStore } from "@earendil-works/pi-ai";
import { googlePerUserQuotaProvider } from "@earendil-works/pi-ai/providers/google-per-user-quota";
import { APP_NAME, BRAND, VERSION } from "../../../../config.ts";
import { envValue } from "../../../brand.ts";
import { bunKeyringBackend, createKeyringSecretStore } from "../../../keyring-secret-store.ts";
import type { ExtensionAPI } from "../../types.ts";

export interface GooglePerUserQuotaRegistration {
	env: NodeJS.ProcessEnv;
	/** Product token and version Google identifies the app by. */
	identity: { product: string; version: string };
	secretStore: SecretStore;
}

function enabled(value: string | undefined): boolean {
	return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** Register the provider only when the flag is on and the host app's client is configured. */
export function registerGooglePerUserQuota(pi: ExtensionAPI, registration: GooglePerUserQuotaRegistration): void {
	const { env, identity, secretStore } = registration;
	if (!enabled(envValue("GOOGLE_PER_USER_QUOTA", env))) return;
	const clientId = envValue("GOOGLE_PER_USER_QUOTA_CLIENT_ID", env)?.trim();
	const clientSecret = envValue("GOOGLE_PER_USER_QUOTA_CLIENT_SECRET", env)?.trim();
	if (!clientId || !clientSecret) return;
	pi.registerProvider(
		googlePerUserQuotaProvider({
			client: { clientId, clientSecret },
			secretStore,
			userAgent:
				envValue("GOOGLE_PER_USER_QUOTA_USER_AGENT", env)?.trim() || identity.product + "/" + identity.version,
		}),
	);
}

export default function googlePerUserQuotaExtension(pi: ExtensionAPI): void {
	registerGooglePerUserQuota(pi, {
		env: process.env,
		identity: { product: BRAND?.userAgent ?? APP_NAME, version: BRAND?.displayVersion ?? VERSION },
		secretStore: createKeyringSecretStore(APP_NAME, bunKeyringBackend()),
	});
}
