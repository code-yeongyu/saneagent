import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.ts";
import type { OAuthAuth, OAuthCredential } from "../src/auth/types.ts";
import { createModels, createProvider } from "../src/models.ts";
import { OAuthReauthorizationRequiredError } from "../src/utils/oauth-refresh-error.ts";

// senpi#5033 / #5107: a refresh token the endpoint refused is removed from storage, never retried.
const PROVIDER = "refusal-test";

const stale: OAuthCredential = {
	type: "oauth",
	access: "stale-access",
	refresh: "refused-refresh",
	expires: 0,
	clientId: "oaiapp_synthetic",
	scopes: ["chatgpt.tokens.use.direct"],
};

function refusing(beforeRefusal: () => Promise<void> = async () => {}): OAuthAuth {
	return {
		...openaiChatGPTOAuth,
		refresh: vi.fn(async () => {
			await beforeRefusal();
			throw new OAuthReauthorizationRequiredError("refresh_token_reused", 401);
		}),
	};
}

function modelsWith(credentials: InMemoryCredentialStore, oauth: OAuthAuth) {
	const models = createModels({ credentials });
	models.setProvider(
		createProvider({
			id: PROVIDER,
			auth: { oauth },
			models: [],
			api: {
				stream: () => {
					throw new Error("Not used");
				},
				streamSimple: () => {
					throw new Error("Not used");
				},
			},
		}),
	);
	return models;
}

describe("refused refresh token (senpi#5033)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("clears the refused refresh token, keeps the registration and surfaces the typed error", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(PROVIDER, async () => stale);
		const oauth = refusing();
		const models = modelsWith(credentials, oauth);

		const failure = await models.getAuth(PROVIDER).catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "oauth" });
		expect(Reflect.get(Object(failure), "cause")).toBeInstanceOf(OAuthReauthorizationRequiredError);
		const stored = await credentials.read(PROVIDER);
		expect(stored).toMatchObject({ type: "oauth", refresh: "", clientId: "oaiapp_synthetic" });
		expect(JSON.stringify(stored)).not.toContain("refused-refresh");
	});

	it("clears only the refused account of a pool", async () => {
		const credentials = new InMemoryCredentialStore();
		const healthy = {
			...stale,
			access: "healthy-access",
			refresh: "healthy-refresh",
			expires: Date.now() + 3_600_000,
		};
		await credentials.modify(PROVIDER, async () => ({
			...healthy,
			accounts: [
				{ ...healthy, name: "healthy" },
				{ ...stale, name: "refused" },
			],
		}));
		const models = modelsWith(credentials, refusing());

		await expect(models.getAuth(PROVIDER, { slotName: "refused" })).rejects.toMatchObject({ code: "oauth" });
		const stored = await credentials.read(PROVIDER);
		expect(stored).toMatchObject({
			access: "healthy-access",
			refresh: "healthy-refresh",
			accounts: [
				{ name: "healthy", refresh: "healthy-refresh" },
				{ name: "refused", refresh: "" },
			],
		});
		expect(JSON.stringify(stored)).not.toContain("refused-refresh");
		expect(await models.getAuth(PROVIDER, { slotName: "healthy" })).toMatchObject({
			auth: { apiKey: "healthy-access" },
		});
	});

	it("leaves a concurrent successful refresh in place", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(PROVIDER, async () => stale);
		const rotated = {
			...stale,
			access: "rotated-access",
			refresh: "rotated-refresh",
			expires: Date.now() + 3_600_000,
		};
		const models = modelsWith(
			credentials,
			refusing(async () => {
				await credentials.modify(PROVIDER, async () => rotated);
			}),
		);

		await expect(models.getAuth(PROVIDER)).rejects.toMatchObject({ code: "oauth" });
		expect(await credentials.read(PROVIDER)).toEqual(rotated);
		expect(await models.getAuth(PROVIDER)).toMatchObject({ auth: { apiKey: "rotated-access" } });
	});

	it("refuses to renew a ChatGPT session whose refresh token was cleared, without a token request", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const refresh = openaiChatGPTOAuth.refresh;
		if (!refresh) throw new Error("Missing ChatGPT refresh");

		await expect(refresh({ ...stale, refresh: "" }, new AbortController().signal)).rejects.toBeInstanceOf(
			OAuthReauthorizationRequiredError,
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
