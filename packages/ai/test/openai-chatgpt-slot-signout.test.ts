import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.ts";
import type { OAuthCredential } from "../src/auth/types.ts";
import { createModels, createProvider, type Models } from "../src/models.ts";
import type { Api, Model, StreamOptions } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

// senpi#5025 / #5107: signing out one account must not refuse or interrupt requests resolved to another.
const DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration";
const REVOCATION = "https://auth.openai.com/oauth/revoke";
const PROVIDER = "siwc-slot-test";

const model: Model<Api> = {
	id: "synthetic-model",
	name: "synthetic-model",
	provider: PROVIDER,
	api: "openai-responses",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function account(name: string): OAuthCredential & { name: string } {
	return {
		type: "oauth",
		name,
		access: `${name}-access`,
		refresh: `${name}-refresh`,
		expires: Date.now() + 3_600_000,
		clientId: "oaiapp_synthetic",
		scopes: ["chatgpt.tokens.use.direct"],
	};
}

async function twoAccounts() {
	const credentials = new InMemoryCredentialStore();
	const { name: _name, ...flatFirst } = account("first");
	await credentials.modify(PROVIDER, async () => ({ ...flatFirst, accounts: [account("first"), account("second")] }));
	const dispatched: PromiseWithResolvers<StreamOptions>[] = [];
	const models = createModels({ credentials });
	models.setProvider(
		createProvider({
			id: PROVIDER,
			auth: { oauth: openaiChatGPTOAuth },
			models: [],
			api: {
				stream: (_model, _context, options) => {
					const stream = new AssistantMessageEventStream();
					if (!options?.signal) throw new Error("Missing request cancellation signal");
					options.signal.addEventListener("abort", () => stream.end(), { once: true });
					dispatched.shift()?.resolve(options);
					return stream;
				},
				streamSimple: () => {
					throw new Error("Not used");
				},
			},
		}),
	);
	return { models, credentials, dispatched };
}

function pendingRevocation() {
	const started = Promise.withResolvers<void>();
	const response = Promise.withResolvers<Response>();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === DISCOVERY) return Response.json({ revocation_endpoint: REVOCATION });
			expect(new URLSearchParams(String(init?.body)).get("token")).toBe("first-refresh");
			started.resolve();
			return response.promise;
		}),
	);
	return { started: started.promise, answer: () => response.resolve(new Response(null, { status: 200 })) };
}

function dispatch(
	models: Models,
	dispatched: PromiseWithResolvers<StreamOptions>[],
	slotName?: string,
): Promise<StreamOptions> {
	const sent = Promise.withResolvers<StreamOptions>();
	dispatched.push(sent);
	models.stream(model, { messages: [] }, slotName === undefined ? {} : { slotName });
	return sent.promise;
}

describe("per-account sign-out isolation (senpi#5025)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("keeps authenticating requests resolved to another account while one account signs out", async () => {
		const { models } = await twoAccounts();
		const revocation = pendingRevocation();
		const logout = models.logout(PROVIDER, { slotId: "first" });
		await revocation.started;

		expect(await models.getAuth(model, { slotName: "second" })).toMatchObject({
			auth: { apiKey: "second-access" },
		});
		expect(await models.getAuth(model, { slotName: "first" })).toBeUndefined();

		revocation.answer();
		expect(await logout).toEqual({ status: "revoked" });
		expect(await models.getAuth(model, { slotName: "first" })).toBeUndefined();
		expect(await models.getAuth(model, { slotName: "second" })).toMatchObject({
			auth: { apiKey: "second-access" },
		});
	});

	it("sends a request on the account it names, without passing the account name to the provider", async () => {
		const { models, dispatched } = await twoAccounts();
		const options = await dispatch(models, dispatched, "second");
		expect(options.apiKey).toBe("second-access");
		expect(options).not.toHaveProperty("slotName");
	});

	it("dispatches a request named for another account while one account signs out", async () => {
		const { models, dispatched } = await twoAccounts();
		const revocation = pendingRevocation();
		const logout = models.logout(PROVIDER, { slotId: "first" });
		await revocation.started;

		const options = await dispatch(models, dispatched, "second");
		expect(options.apiKey).toBe("second-access");
		expect(options.signal?.aborted).toBe(false);
		await expect(models.complete(model, { messages: [] }, { slotName: "first" })).resolves.toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("Provider is not configured"),
		});

		revocation.answer();
		await logout;
	});

	it("interrupts only the signed-out account's active requests before revoking", async () => {
		const { models, dispatched } = await twoAccounts();
		const first = await dispatch(models, dispatched, "first");
		const second = await dispatch(models, dispatched, "second");
		const unnamed = await dispatch(models, dispatched);
		const revocation = pendingRevocation();
		const logout = models.logout(PROVIDER, { slotId: "first" });
		await revocation.started;

		expect(first.signal?.aborted).toBe(true);
		// A request that named no account used the default projection, which this sign-out rewrites.
		expect(unnamed.signal?.aborted).toBe(true);
		expect(second.signal?.aborted).toBe(false);

		revocation.answer();
		await logout;
		expect(second.signal?.aborted).toBe(false);
	});

	it("still refuses every account while the whole provider signs out", async () => {
		const { models } = await twoAccounts();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === DISCOVERY) return Response.json({ revocation_endpoint: REVOCATION });
				started.resolve();
				return response.promise;
			}),
		);
		const logout = models.logout(PROVIDER);
		await started.promise;
		expect(await models.getAuth(model, { slotName: "second" })).toBeUndefined();
		expect(await models.getAuth(model)).toBeUndefined();
		response.resolve(new Response(null, { status: 200 }));
		await logout;
	});
});
