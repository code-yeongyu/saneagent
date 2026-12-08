import { fauxProvider, InMemoryModelsStore, type LoginOptions } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { ModelsService } from "../src/experimental/mini/worker/models-service.ts";

// senpi#5107: a login from the mini worker names this installation, like the TUI and RPC logins do.
describe("mini worker login", () => {
	it("hands the provider login this installation's device id", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const seen: (LoginOptions | undefined)[] = [];
		const faux = fauxProvider({ models: [{ id: "login-model" }] });
		await runtime.registerNativeProvider({
			...faux.provider,
			auth: {
				...faux.provider.auth,
				oauth: {
					name: "Login probe",
					login: async (_interaction, options) => {
						seen.push(options);
						return { type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 60_000 };
					},
					refresh: async (credential) => credential,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
		});
		const service = new ModelsService(runtime, () => {}, { getDeviceId: () => "installation-device-id" });

		expect(await service.login(faux.provider.id, "oauth")).toEqual({ ok: true });
		expect(seen.map((options) => options?.getDeviceId?.())).toEqual(["installation-device-id"]);
	});
});
