// senpi#6884: a ChatGPT sign-out keeps the provider's registration in auth.json with every token cleared and
// `signedOut: true`. That retained entry is not a sign-in: no request can resolve against it, so every presence
// boundary (`hasAuth`, `getAuthStatus`, the runtime's stored-provider set, `getAvailable`) must report the provider
// as not configured - in the process that signed out and in a fresh process over the same auth.json - while a pool
// with one signed-in account stays configured.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginRowStatus } from "../../../src/core/auth-providers.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { brandEnvNames } from "../../../src/core/brand.ts";
import { ModelRegistry } from "../../../src/core/model-registry.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";

const PROVIDER = "chatgpt-subscription";
const API_KEY_PROVIDER = "openai";
const DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration";
const REVOCATION = "https://auth.openai.com/oauth/revoke";

let agentDir: string;
let authPath: string;

function account(name: string): OAuthCredential & { name: string } {
	return {
		name,
		type: "oauth",
		access: `synthetic-access-${name}`,
		refresh: `synthetic-refresh-${name}`,
		expires: Date.now() + 3_600_000,
		clientId: "oaiapp_synthetic",
		scopes: ["chatgpt.tokens.use.direct"],
	};
}

function writeAuth(chatgpt: object): void {
	writeFileSync(
		authPath,
		JSON.stringify({ [PROVIDER]: chatgpt, [API_KEY_PROVIDER]: { type: "api_key", key: "sk-test-6884" } }),
	);
}

function stubRevocationEndpoint(): void {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === DISCOVERY) return Response.json({ revocation_endpoint: REVOCATION });
			if (url === REVOCATION) return new Response(null, { status: 200 });
			throw new Error(`unexpected fetch ${url}`);
		}),
	);
}

async function openProcess() {
	const storage = AuthStorage.create(authPath);
	const runtime = await ModelRuntime.create({ credentials: storage, modelsPath: null, refreshOnCreate: false });
	return { storage, runtime, registry: new ModelRegistry(runtime, storage) };
}

async function presence(process: Awaited<ReturnType<typeof openProcess>>, provider = PROVIDER) {
	const available = await process.runtime.getAvailable();
	return {
		has: process.storage.has(provider),
		hasAuth: process.storage.hasAuth(provider),
		status: process.storage.getAuthStatus(provider).configured,
		runtimeStatus: process.runtime.getProviderAuthStatus(provider).configured,
		registryStatus: process.registry.getProviderAuthStatus(provider).configured,
		configured: process.runtime.hasConfiguredAuth(provider),
		loginRow:
			loginRowStatus(
				process.registry,
				{ id: provider, name: provider },
				provider === PROVIDER ? "oauth" : "api_key",
			) !== undefined,
		listed: (await process.storage.list()).some((entry) => entry.providerId === provider),
		available: available.some((model) => model.provider === provider),
		registryAvailable: process.registry.getAvailable().some((model) => model.provider === provider),
	};
}

const CONFIGURED = {
	has: true,
	hasAuth: true,
	status: true,
	runtimeStatus: true,
	registryStatus: true,
	configured: true,
	loginRow: true,
	listed: true,
	available: true,
	registryAvailable: true,
};
const NOT_CONFIGURED = Object.fromEntries(Object.keys(CONFIGURED).map((key) => [key, false]));

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "senpi-6884-"));
	authPath = join(agentDir, "auth.json");
	for (const name of brandEnvNames("CODING_AGENT_DIR")) vi.stubEnv(name, agentDir);
	vi.stubEnv("OPENAI_API_KEY", undefined);
	stubRevocationEndpoint();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

describe("a signed-out ChatGPT subscription is not configured (#6884)", () => {
	it("a full logout leaves the registration but reports the provider unconfigured, before and after a restart", async () => {
		// Given: one signed-in ChatGPT account beside an API-key provider.
		const { name: _name, ...flat } = account("work");
		writeAuth(flat);
		const signedIn = await openProcess();
		expect(await presence(signedIn)).toEqual(CONFIGURED);

		// When: the provider is signed out, and a fresh process opens the same auth.json.
		await signedIn.runtime.logoutProvider(PROVIDER);
		const restarted = await openProcess();

		// Then: the registration is retained, but no presence boundary counts it; the API key is untouched.
		expect(JSON.parse(readFileSync(authPath, "utf8"))[PROVIDER]).toMatchObject({ signedOut: true, access: "" });
		expect(await presence(signedIn)).toEqual(NOT_CONFIGURED);
		expect(await presence(restarted)).toEqual(NOT_CONFIGURED);
		expect(await presence(restarted, API_KEY_PROVIDER)).toEqual(CONFIGURED);
	});

	it("a pool stays configured while one account is signed in and stops once every account is signed out", async () => {
		// Given: a pooled ChatGPT credential with two signed-in accounts.
		const work = account("work");
		const { name: _name, ...flat } = work;
		writeAuth({ ...flat, accounts: [work, account("home")] });
		const running = await openProcess();

		// When: one account signs out.
		await running.runtime.logoutProvider(PROVIDER, { slotId: "work" });

		// Then: the signed-in sibling keeps the provider configured, also after a restart.
		expect(await presence(running)).toEqual(CONFIGURED);
		expect(await presence(await openProcess())).toEqual(CONFIGURED);

		// When: the last account signs out too.
		await running.runtime.logoutProvider(PROVIDER, { slotId: "home" });

		// Then: the fully signed-out pool is not configured anywhere.
		expect(await presence(running)).toEqual(NOT_CONFIGURED);
		expect(await presence(await openProcess())).toEqual(NOT_CONFIGURED);
	});

	it("signing in again over the retained registration makes the provider configured again", async () => {
		// Given: a signed-out registration, as a full logout leaves it.
		const { name: _name, ...flat } = account("work");
		writeAuth({ ...flat, access: "", refresh: "", expires: 0, signedOut: true });
		const restarted = await openProcess();
		expect(await presence(restarted)).toEqual(NOT_CONFIGURED);

		// When: a new sign-in stores fresh tokens for the provider.
		restarted.storage.set(PROVIDER, { ...flat, access: "fresh-access", refresh: "fresh-refresh" });

		// Then: the provider is configured again, in this process and the next.
		expect(await presence(restarted)).toEqual(CONFIGURED);
		expect(await presence(await openProcess())).toEqual(CONFIGURED);
	});
});
