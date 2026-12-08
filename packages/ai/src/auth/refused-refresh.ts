import { OAuthReauthorizationRequiredError } from "../utils/oauth-refresh-error.ts";
import { mergeRefreshed, mergeRefreshedSlot } from "./pool/slots.ts";
import type { Credential, CredentialStore, OAuthCredential } from "./types.ts";

/**
 * When the token endpoint refuses the refresh grant, remove that dead refresh token from storage so it is
 * never sent again (senpi#5033). The write compares on the refused token: an account another writer rotated
 * or signed out meanwhile keeps what it holds now. Any other failure leaves storage untouched.
 */
export async function forgetRefusedRefresh(
	credentials: CredentialStore,
	providerId: string,
	slotName: string | undefined,
	refused: OAuthCredential,
	view: (credential: Credential | undefined) => OAuthCredential | undefined,
	failure: unknown,
): Promise<void> {
	if (!(failure instanceof OAuthReauthorizationRequiredError)) return;
	try {
		await credentials.modify(providerId, async (stored) => {
			const account = view(stored);
			if (stored?.type !== "oauth" || account?.refresh !== refused.refresh) return undefined;
			const cleared: Credential = { ...account, refresh: "" };
			return slotName === undefined
				? mergeRefreshed(stored, cleared)
				: mergeRefreshedSlot(stored, slotName, cleared);
		});
	} catch {
		// The refusal is what the caller must see; the next refresh compares against the same token again.
		console.warn(
			"OAuth refused refresh token not cleared",
			JSON.stringify({ provider: providerId, ...(slotName ? { slot: slotName } : {}) }),
		);
	}
}
