import type { OAuthAuth, OAuthCredential } from "./types.ts";

const SIWC_REGISTRATION = ["issuer", "subject", "clientId"] as const;

/**
 * Whether two OAuth credentials name the same sign-in. A provider identity names a person, not a grant: the legacy
 * Codex route and Sign in with ChatGPT, and SIWC registrations with different client IDs, hold separate grants for one
 * person, so a route change is always a different account and SIWC compares its registration, never the identity.
 * `unknown` means only token continuity can tell.
 */
export function compareOAuthAccounts(
	original: OAuthCredential,
	current: OAuthCredential,
	accountIdentity: OAuthAuth["accountIdentity"],
): "same" | "changed" | "unknown" {
	if ((original.route ?? "codex") !== (current.route ?? "codex")) return "changed";
	if (current.route === "siwc") {
		const recorded = (credential: OAuthCredential, field: (typeof SIWC_REGISTRATION)[number]) =>
			typeof credential[field] === "string" && credential[field].trim() !== "";
		if (!SIWC_REGISTRATION.every((field) => recorded(original, field) && recorded(current, field))) return "unknown";
		return SIWC_REGISTRATION.every((field) => original[field] === current[field]) ? "same" : "changed";
	}
	const originalIdentity = accountIdentity?.(original);
	const currentIdentity = accountIdentity?.(current);
	if (originalIdentity === undefined || currentIdentity === undefined) return "unknown";
	return originalIdentity === currentIdentity ? "same" : "changed";
}

/**
 * Bind one completed refresh to both its input and output. A writer that copies
 * old metadata onto different tokens cannot make those tokens a continuation.
 */
export async function refreshContinuity(previous: OAuthCredential, current: OAuthCredential): Promise<string> {
	const input = JSON.stringify([previous.access, previous.refresh, current.access, current.refresh]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
