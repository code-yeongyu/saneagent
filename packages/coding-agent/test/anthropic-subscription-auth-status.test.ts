import type { AuthCheck, AuthContext, OAuthCredential } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { emptyCredential } from "../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { createOAuthConfig } from "../src/core/extensions/builtin/anthropic-subscription/oauth-login.ts";
import { cliSlot } from "./support/claude-cli-test-slots.ts";

type OAuthAvailabilityCheck = (input: {
	ctx: AuthContext;
	credential?: OAuthCredential;
}) => Promise<AuthCheck | undefined>;

function authContext(environment: Record<string, string> = {}): AuthContext {
	return {
		env: async (name) => environment[name],
		fileExists: async () => false,
	};
}

type TokenInjectionLane = "oauth-slots" | "config-dir" | "ambient";
type ProviderSettings = { tokenInjection?: TokenInjectionLane; enabled?: boolean };

function availabilityCheck(
	readAmbientAuthStatus: () => Promise<boolean>,
	readSettings?: () => ProviderSettings | undefined,
): OAuthAvailabilityCheck {
	const config = createOAuthConfig({
		readCurrent: async () => undefined,
		readAmbientAuthStatus,
		readSettings,
	} as Parameters<typeof createOAuthConfig>[0] & {
		readAmbientAuthStatus: () => Promise<boolean>;
		readSettings?: () => ProviderSettings | undefined;
	}) as ReturnType<typeof createOAuthConfig> & { check?: OAuthAvailabilityCheck };
	expect(config.check).toBeTypeOf("function");
	return config.check as OAuthAvailabilityCheck;
}

// A stored Claude account is a Claude CLI account (senpi#4436).
function account(name = "managed") {
	return cliSlot(name);
}

describe("claude-sdk-oauth availability", () => {
	it("accepts a stored managed account without probing ambient auth", async () => {
		const readAmbientAuthStatus = vi.fn(async () => false);
		const check = availabilityCheck(readAmbientAuthStatus);
		const credential = { ...emptyCredential(), accounts: [account()] };

		expect(await check({ ctx: authContext(), credential })).toEqual({
			type: "oauth",
			source: "Anthropic Subscription",
		});
		expect(readAmbientAuthStatus).not.toHaveBeenCalled();
	});

	it("does not count a lone legacy token slot as a configured account", async () => {
		const readAmbientAuthStatus = vi.fn(async () => true);
		const check = availabilityCheck(readAmbientAuthStatus);
		const legacy = { name: "legacy", refresh: "refresh", access: "access", expires: Date.now() + 60_000 };
		const credential = { ...emptyCredential(), accounts: [legacy] };

		expect(await check({ ctx: authContext(), credential })).toBeUndefined();
		expect(readAmbientAuthStatus).not.toHaveBeenCalled();
	});

	it("rejects a persisted empty managed credential when ambient auth is logged out", async () => {
		const check = availabilityCheck(
			async () => false,
			() => ({ enabled: true }),
		);
		expect(await check({ ctx: authContext(), credential: emptyCredential() })).toBeUndefined();
	});

	it("rejects a logged-out ambient Claude CLI", async () => {
		const check = availabilityCheck(
			async () => false,
			() => ({ enabled: true }),
		);
		expect(await check({ ctx: authContext() })).toBeUndefined();
	});

	it("reports unconfigured when explicit ambient setting, stored accounts, and ambient CLI logged out", async () => {
		const readAmbientAuthStatus = vi.fn(async () => false);
		const check = availabilityCheck(readAmbientAuthStatus, () => ({ tokenInjection: "ambient", enabled: true }));
		const credential = { ...emptyCredential(), accounts: [account()] };

		expect(await check({ ctx: authContext(), credential })).toBeUndefined();
		expect(readAmbientAuthStatus).toHaveBeenCalled();
	});

	it("reports configured when explicit ambient setting, stored accounts, and ambient CLI logged in", async () => {
		const check = availabilityCheck(
			async () => true,
			() => ({ tokenInjection: "ambient", enabled: true }),
		);
		const credential = { ...emptyCredential(), accounts: [account()] };

		expect(await check({ ctx: authContext(), credential })).toEqual({
			type: "oauth",
			source: "Anthropic Subscription",
		});
	});
});
