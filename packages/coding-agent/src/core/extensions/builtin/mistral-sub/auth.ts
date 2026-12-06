import type { AuthContext, AuthResult } from "@earendil-works/pi-ai";
import { resolveVibeAcp } from "./vibe.ts";

export const MISTRAL_SUB_AUTH_SOURCE = "vibe-acp (Mistral Vibe login)";

/**
 * Available while `vibe-acp` is installed: ambient like vertex-model-garden (senpi#2327), so the
 * lane is selectable but never outranks a provider the user configured. The login itself is not
 * probed here. Vibe keeps it in its own store (`vibe --setup`) or the OS keyring, which this
 * resolver cannot read, so a missing login surfaces at the first request as Vibe's own error
 * instead of hiding the lane with no explanation.
 */
export async function resolveMistralSubAmbient(input: {
	ctx: AuthContext;
	signal: AbortSignal;
}): Promise<AuthResult | undefined> {
	input.signal.throwIfAborted();
	const bin = await resolveVibeAcp({
		env: (name) => input.ctx.env(name),
		isExecutableFile: (path) => input.ctx.fileExists(path),
	});
	if (bin === undefined) return undefined;
	return { auth: {}, source: MISTRAL_SUB_AUTH_SOURCE, ambient: true };
}
