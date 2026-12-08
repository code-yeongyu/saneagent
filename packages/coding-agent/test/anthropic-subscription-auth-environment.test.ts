import { describe, expect, it } from "vitest";
import {
	mergeRequestAuthEnvironment,
	stripAmbientAuthEnvironment,
	stripManagedAuthEnvironment,
} from "../src/core/extensions/builtin/anthropic-subscription/auth-environment.ts";

const hostAuth = {
	ANTHROPIC_API_KEY: "dummy-api-key",
	ANTHROPIC_AUTH_TOKEN: "dummy-auth-token",
	ANTHROPIC_BASE_URL: "https://gateway.invalid",
	ANTHROPIC_CUSTOM_HEADERS: "x-gateway-key: dummy-header",
	CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3",
	CLAUDE_CODE_USE_GATEWAY: "1",
	SENPI_SEED: "dummy-seed",
};

const kept = {
	PATH: "/usr/bin",
	CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth",
	CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "4",
	CLAUDE_CODE_USE_BEDROCK: "1",
	CLAUDE_CODE_USE_VERTEX: "1",
	CLAUDE_CODE_USE_FOUNDRY: "1",
};

// senpi#1195 review: an API-key descriptor and a gateway switch are host API/gateway auth like the key itself.
describe("stripAmbientAuthEnvironment", () => {
	it("drops the host API-key descriptor and the gateway switch with the rest of the host API and gateway auth", () => {
		expect(stripAmbientAuthEnvironment({ ...kept, ...hostAuth })).toEqual(kept);
	});

	// Windows env names are case-insensitive: Claude Code reads `anthropic_api_key` as ANTHROPIC_API_KEY there.
	it("drops differently cased host auth names and SENPI_* names", () => {
		const cased = Object.fromEntries(
			Object.entries(hostAuth).map(([name, value], index) => [
				index % 2 === 0 ? name.toLowerCase() : name[0] + name.slice(1).toLowerCase(),
				value,
			]),
		);
		expect(stripAmbientAuthEnvironment({ ...kept, ...cased })).toEqual(kept);
	});
});

describe("stripManagedAuthEnvironment", () => {
	it("drops differently cased host logins and cloud switches on top of the ambient strip", () => {
		expect(
			stripManagedAuthEnvironment({
				PATH: "/usr/bin",
				claude_code_oauth_token: "dummy-oauth",
				Claude_Code_OAuth_Token_2: "dummy-oauth-2",
				claude_code_use_bedrock: "1",
				Anthropic_Api_Key: "dummy-api-key",
			}),
		).toEqual({ PATH: "/usr/bin" });
	});
});

describe("mergeRequestAuthEnvironment", () => {
	it("replaces differently cased host OAuth tokens with the request's token", () => {
		expect(
			mergeRequestAuthEnvironment(
				{ PATH: "/usr/bin", claude_code_oauth_token: "host-oauth" },
				{ CLAUDE_CODE_OAUTH_TOKEN: "request-oauth" },
			),
		).toEqual({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "request-oauth" });
	});
});
