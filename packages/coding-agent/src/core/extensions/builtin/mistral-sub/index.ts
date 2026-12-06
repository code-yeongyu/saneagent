import type { ExtensionAPI } from "../../types.ts";
import { resolveMistralSubAmbient } from "./auth.ts";
import { MISTRAL_SUB_MODELS } from "./models.ts";
import { streamMistralSub } from "./stream.ts";

export const MISTRAL_SUB_PROVIDER_ID = "mistral-sub";

/**
 * The `mistral-sub` lane: Mistral's own Vibe harness (`vibe-acp`) as an ACP agent, so a Vibe / Le
 * Chat subscription's Vibe allowance can be used from senpi. Ambient like vertex-model-garden
 * (senpi#2327): available only while `vibe-acp` is found, never an explicitly configured
 * provider, and never an automatic fallback target.
 */
export function registerMistralSub(pi: ExtensionAPI): void {
	pi.registerProvider(MISTRAL_SUB_PROVIDER_ID, {
		name: "Mistral Vibe (subscription)",
		api: MISTRAL_SUB_PROVIDER_ID,
		baseUrl: MISTRAL_SUB_PROVIDER_ID,
		// Every request runs through the local vibe-acp under a login stored on this machine.
		localOnly: true,
		ambientAuth: {
			name: "Vibe login (vibe-acp)",
			resolve: resolveMistralSubAmbient,
		},
		models: MISTRAL_SUB_MODELS,
		streamSimple: (model, context, options) => streamMistralSub(model, context, options),
		fallbackEligible: () => false,
	});
}

export default function mistralSubExtension(pi: ExtensionAPI): void {
	registerMistralSub(pi);
}
