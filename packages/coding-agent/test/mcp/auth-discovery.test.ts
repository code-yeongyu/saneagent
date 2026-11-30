import { describe, expect, it } from "vitest";
import { discoverMcpAuthorization } from "../../src/core/extensions/builtin/mcp/auth/discovery.ts";
import {
	AS_ISSUER,
	CHALLENGE_PRM_URL,
	MCP_URL,
	type ProtectedResourceState,
	protectedResource,
} from "./fixtures/oauth-protected-resource.ts";

// X-2 discovery contract (RFC 9728 section 3, MCP authorization server discovery MUST): the challenge's metadata URL
// is looked up first, a missing document is "absent" with the MCP origin as authorization server, and a metadata URL
// that cannot be reached is a retriable failure, never a silent fallback to another authorization server.

const metadataRequests = (fixture: ReturnType<typeof protectedResource>): string[] =>
	fixture.requests
		.filter((entry) => entry.url.origin === new URL(MCP_URL).origin && entry.method === "GET")
		.map((entry) => entry.url.pathname);

describe("discoverMcpAuthorization", () => {
	it("#given the challenge's resource_metadata URL #then it is looked up first and recorded", async () => {
		const fixture = protectedResource({ prmLocation: "challenge-only" });

		const result = await discoverMcpAuthorization(MCP_URL, {
			resourceMetadataUrl: CHALLENGE_PRM_URL,
			fetchFn: fixture.fetchFn,
		});

		expect(result.kind).toBe("found");
		expect(result.info.authorizationServerUrl).toBe(AS_ISSUER);
		expect(result.info.authorizationServerMetadata?.issuer).toBe(AS_ISSUER);
		expect(result.info.resourceMetadataUrl).toBe(CHALLENGE_PRM_URL);
		expect(metadataRequests(fixture)[0]).toBe(new URL(CHALLENGE_PRM_URL).pathname);
	});

	it("#given no challenge #then the path-inserted well-known URL is tried before the root one", async () => {
		const fixture = protectedResource();

		const result = await discoverMcpAuthorization(MCP_URL, { fetchFn: fixture.fetchFn });

		expect(result.kind).toBe("found");
		expect(metadataRequests(fixture)).toEqual(["/.well-known/oauth-protected-resource/mcp"]);
	});

	it("#given every metadata URL answers 404 #then the result is absent with the MCP origin as authorization server", async () => {
		const fixture = protectedResource({ prmLocation: "challenge-only" });

		const result = await discoverMcpAuthorization(MCP_URL, { fetchFn: fixture.fetchFn });

		expect(result.kind).toBe("absent");
		expect(result.info.authorizationServerUrl).toBe("https://mcp.example.com/");
		expect(result.info.resourceMetadataUrl).toBeUndefined();
		expect(metadataRequests(fixture).slice(0, 2)).toEqual([
			"/.well-known/oauth-protected-resource/mcp",
			"/.well-known/oauth-protected-resource",
		]);
	});

	it.each<[string, Partial<ProtectedResourceState>]>([
		["a network error", { prmFault: "network" }],
		["a 503", { prmFault: 503 }],
	])("#given %s on the metadata URL #then discovery fails retriably", async (_case, fault) => {
		const fixture = protectedResource(fault);

		await expect(discoverMcpAuthorization(MCP_URL, { fetchFn: fixture.fetchFn })).rejects.toMatchObject({
			oauthKind: "transient",
			retriable: true,
			terminal: false,
		});
	});
});
