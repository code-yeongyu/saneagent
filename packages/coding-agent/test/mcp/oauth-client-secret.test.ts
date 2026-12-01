import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAuth, runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import { loadMcpConfig } from "../../src/core/extensions/builtin/mcp/config.ts";
import { resolveMcpConfigGeneration } from "../../src/core/extensions/builtin/mcp/config-generation.ts";
import type { McpServerDeclaredConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { makeRoot, writeJson } from "./config-test-helpers.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const SECRET = "s3cret-client-value";
const env = { TEST_SECRET: SECRET };

// Declared through the real loader, so the `$env` reference is resolved the way a user's config is.
function declared(mcpUrl: string, flow: "code" | "client_credentials"): McpServerDeclaredConfig {
	const root = makeRoot();
	writeJson(join(root.agentDir, "mcp.json"), {
		mcpServers: {
			fix: {
				type: "http",
				url: mcpUrl,
				oauth: { clientId: "cc-client", clientSecret: { $env: "TEST_SECRET" }, flow },
			},
		},
	});
	const config = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, env, projectTrusted: true }).servers.fix
		?.config;
	if (config === undefined) throw new Error("expected the fix server to load");
	return config;
}

async function signIn(mcpUrl: string, dir: string) {
	const logger = createMcpLogger("fix");
	const harness = makeHarness(dir, mcpUrl);
	const deps = { ...harness.deps, config: declared(mcpUrl, "code"), env, logger };
	await runAuthComplete(deps, await followAuthorize(await runAuthStart(deps)));
	return { harness, deps, logger };
}

async function storedFiles(dir: string): Promise<string> {
	const names = await readdir(dir, { recursive: true, withFileTypes: true });
	const files = names.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
	return (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n");
}

async function tokenGrants(fixture: Awaited<ReturnType<typeof idp>>): Promise<[string?, string?][]> {
	const log = await fixture.getLog();
	// The fixture logs each client_credentials grant a second time with the note "m2m".
	return log.requests
		.filter((entry) => entry.path === "/token" && entry.note !== "m2m")
		.map((entry) => [entry.grantType, entry.note]);
}

// Static client credentials (MCP 2026-07-28 client-registration "Pre-registration"): config contract oauth.clientSecret.
describe("mcp oauth configured client secret (audit D-08)", () => {
	it("authenticates the code exchange and the refresh with client_secret_basic", async () => {
		const fixture = await idp(["--require-client-secret-basic=cc-client:s3cret-client-value"]);
		const dir = await agentDir();
		const { harness, deps, logger } = await signIn(fixture.mcpUrl, dir);
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);

		const { config } = await resolveMcpConfigGeneration({ serverName: "fix", declared: deps.config, env });
		const plan = resolveServerAuth({ agentDir: dir, config, env, logger, serverName: "fix" });
		await harness.store.update((current) => ({ ...current, expiresAt: Date.now() }));
		await plan.refresh?.refresh();

		expect(await tokenGrants(fixture)).toEqual([
			["authorization_code", "client_secret_basic"],
			["refresh_token", "client_secret_basic"],
		]);
		expect(await storedFiles(dir)).not.toContain(SECRET);
		expect(logger.getRingBuffer().join("\n")).not.toContain(SECRET);
	});

	it("authenticates the client_credentials grant with client_secret_basic", async () => {
		const fixture = await idp(["--require-client-secret-basic=cc-client:s3cret-client-value"]);
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		await runAuth({ ...harness.deps, config: declared(fixture.mcpUrl, "client_credentials"), env });
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
		expect(await tokenGrants(fixture)).toEqual([["client_credentials", "client_secret_basic"]]);
	});

	it("sends the secret in the body to a server that supports only client_secret_post", async () => {
		const fixture = await idp(["--require-client-secret-post=cc-client:s3cret-client-value"]);
		const { harness } = await signIn(fixture.mcpUrl, await agentDir());
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
		expect(await tokenGrants(fixture)).toEqual([["authorization_code", "client_secret_post"]]);
	});
});
