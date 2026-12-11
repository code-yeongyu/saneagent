import { describe, expect, it } from "vitest";
import type { SecretStore } from "../src/auth/secret-store.ts";
import { builtinProviders } from "../src/providers/all.ts";
import { googlePerUserQuotaProvider } from "../src/providers/google-per-user-quota.ts";

// senpi#8485: the provider exists only when a host app supplies its own Google client.
const noSecrets: SecretStore = { get: async () => undefined, set: async () => {}, delete: async () => {} };

describe("Google per-user quota provider (senpi#8485)", () => {
	it("is not part of the builtin providers", () => {
		expect(builtinProviders().map((provider) => provider.id)).not.toContain("google-per-user-quota");
	});

	it("serves free plan models on the Interactions API with the host app's User-Agent", () => {
		const provider = googlePerUserQuotaProvider({
			client: { clientId: "fake-client-id.example.invalid", clientSecret: "fake-client-secret" },
			secretStore: noSecrets,
			userAgent: "omo/1.2.3",
		});
		expect(provider.id).toBe("google-per-user-quota");
		expect(provider.auth.oauth?.name).toBe("Google AI Ultra plan");
		expect(provider.auth.oauth?.isSubscription).toBe(true);
		const models = provider.getModels();
		expect(models.length).toBeGreaterThan(0);
		for (const model of models) {
			expect(model).toMatchObject({
				api: "google-interactions",
				provider: "google-per-user-quota",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
				headers: { "User-Agent": "omo/1.2.3" },
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		}
	});
});
