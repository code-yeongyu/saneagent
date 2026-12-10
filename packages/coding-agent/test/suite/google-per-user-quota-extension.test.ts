import type { Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { registerGooglePerUserQuota } from "../../src/core/extensions/builtin/google-per-user-quota/index.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createKeyringSecretStore } from "../../src/core/keyring-secret-store.ts";

// senpi#8485: the Google per-user quota provider is off by default and needs the host app's own client.
const CLIENT_ENV = {
	SENPI_GOOGLE_PER_USER_QUOTA_CLIENT_ID: "fake-client-id.example.invalid",
	SENPI_GOOGLE_PER_USER_QUOTA_CLIENT_SECRET: "fake-client-secret",
};
const IDENTITY = { product: "omo", version: "5.1.2" };

function recordRegistrations(env: NodeJS.ProcessEnv): Provider[] {
	const registered: Provider[] = [];
	const pi = {
		registerProvider: (provider: Provider | string) => {
			if (typeof provider !== "string") registered.push(provider);
		},
	} as unknown as ExtensionAPI;
	registerGooglePerUserQuota(pi, {
		env,
		identity: IDENTITY,
		secretStore: createKeyringSecretStore("test", undefined),
	});
	return registered;
}

describe("google-per-user-quota builtin (senpi#8485)", () => {
	it.each([
		["the flag is unset", { ...CLIENT_ENV }],
		["the flag is off", { ...CLIENT_ENV, SENPI_GOOGLE_PER_USER_QUOTA: "0" }],
		["no client is configured", { SENPI_GOOGLE_PER_USER_QUOTA: "1" }],
		[
			"the client secret is missing",
			{ SENPI_GOOGLE_PER_USER_QUOTA: "1", SENPI_GOOGLE_PER_USER_QUOTA_CLIENT_ID: "x" },
		],
	])("registers nothing when %s", (_, env) => {
		expect(recordRegistrations(env)).toEqual([]);
	});

	it("registers the provider with the host app's product/version User-Agent when enabled with a client", () => {
		const [provider, ...rest] = recordRegistrations({ ...CLIENT_ENV, SENPI_GOOGLE_PER_USER_QUOTA: "1" });
		expect(rest).toEqual([]);
		expect(provider.id).toBe("google-per-user-quota");
		expect(provider.auth.oauth?.name).toBe("Google AI Ultra plan");
		for (const model of provider.getModels()) expect(model.headers).toEqual({ "User-Agent": "omo/5.1.2" });
	});

	it("lets the host app set the exact User-Agent", () => {
		const [provider] = recordRegistrations({
			...CLIENT_ENV,
			SENPI_GOOGLE_PER_USER_QUOTA: "1",
			SENPI_GOOGLE_PER_USER_QUOTA_USER_AGENT: "omo/5.1.101",
		});
		for (const model of provider.getModels()) expect(model.headers).toEqual({ "User-Agent": "omo/5.1.101" });
	});
});

describe("OS keyring secret store (senpi#8485)", () => {
	it("stores values under the app's keyring service", async () => {
		const calls: unknown[] = [];
		const entries = new Map<string, string>();
		const store = createKeyringSecretStore("omo", {
			get: async ({ service, name }) => entries.get(service + "/" + name) ?? null,
			set: async ({ service, name, value }) => {
				calls.push({ service, name });
				entries.set(service + "/" + name, value);
			},
			delete: async ({ service, name }) => entries.delete(service + "/" + name),
		});
		expect(await store.get("google-per-user-quota:a")).toBeUndefined();
		await store.set("google-per-user-quota:a", "secret");
		expect(calls).toEqual([{ service: "omo", name: "google-per-user-quota:a" }]);
		expect(await store.get("google-per-user-quota:a")).toBe("secret");
		await store.delete("google-per-user-quota:a");
		expect(await store.get("google-per-user-quota:a")).toBeUndefined();
	});

	it("refuses to store without an OS keyring instead of falling back to a file", async () => {
		const store = createKeyringSecretStore("omo", undefined);
		await expect(store.set("google-per-user-quota:a", "secret")).rejects.toThrow(/keyring/i);
		expect(await store.get("google-per-user-quota:a")).toBeUndefined();
	});
});
