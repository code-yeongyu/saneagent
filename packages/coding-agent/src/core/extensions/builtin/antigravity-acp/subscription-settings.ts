import { z } from "zod";
import { SETTINGS_KEY } from "./constants.ts";
import { readGlobalSettingsRecord } from "./settings.ts";

const subscriptionSchema = z.object({
	enabled: z.boolean().optional(),
});

export type SubscriptionSettings = Readonly<z.infer<typeof subscriptionSchema>>;

/** Account delegation has its own opt-in; the API provider's login never enables it. */
export function loadSubscriptionSettings(
	agentDir: string,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): SubscriptionSettings {
	let settings: SubscriptionSettings = {};
	try {
		const raw = readGlobalSettingsRecord(agentDir);
		if (raw !== undefined) {
			const file = z.object({
				[SETTINGS_KEY]: z.object({ subscription: subscriptionSchema.optional() }).optional(),
			});
			settings = file.parse(raw)[SETTINGS_KEY]?.subscription ?? {};
		}
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		// Missing or invalid global settings cannot opt in.
	}
	const enabled = environment.SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED?.trim().toLowerCase();
	return {
		...settings,
		...(enabled !== undefined ? { enabled: enabled === "true" || enabled === "1" } : {}),
	};
}
