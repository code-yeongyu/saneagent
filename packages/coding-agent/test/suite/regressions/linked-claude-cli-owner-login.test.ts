/**
 * A Dori runs a Claude CLI account on its owner's Claude login. On macOS the claude CLI keeps that login in a Keychain
 * item only the claude binary may read, and only the CLI refreshes it, so senpi never reads it: the child gets this
 * agent dir's own `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` naming the owner's account dir, and the
 * CLI reads and renews the owner's item in place. The owner dir comes from the launch environment
 * (`<BRAND>_LINKED_SIGN_IN_OWNER_DIR`), else from the spelling of the `auth.json` link (Claude hashes the spelling).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import type { SDKMessage, SdkQuery } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import {
	overrideContinuityObservabilityBoundary,
	resetContinuityObservabilityBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-observability.ts";
import { withAuthGuidance } from "../../../src/core/extensions/builtin/anthropic-subscription/stream-guidance.ts";
import { cliLaneEnv, cliSlot } from "../../support/claude-cli-test-slots.ts";

const OWNER_ENV = "SENPI_LINKED_SIGN_IN_OWNER_DIR";
const NOT_LOGGED_IN = "Not logged in · Please run /login";
const REFRESH_REFUSED = "OAuth session expired and could not be refreshed";
const slot = cliSlot("owner");
const stored = JSON.stringify({ "anthropic-subscription": addAccount(emptyCredential(), slot) });
const roots: string[] = [];
let logged: string[] = [];

afterEach(() => {
	resetAuthLaneBoundary();
	resetContinuityObservabilityBoundary();
	logged = [];
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agentDir(root: string, name: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { mode: 0o700 });
	return dir;
}

/** An owner agent dir whose account dir holds a valid file-store token, so a token read would be observable. */
function ownerWithToken(root: string, name: string): string {
	const owner = agentDir(root, name);
	writeFileSync(join(owner, "auth.json"), stored, { mode: 0o600 });
	const seat = accountDirFor(owner, slot.dirId);
	mkdirSync(seat, { recursive: true, mode: 0o700 });
	const credentials = { claudeAiOauth: { accessToken: `${name}-access`, expiresAt: Date.now() + 3_600_000 } };
	writeFileSync(join(seat, ".credentials.json"), JSON.stringify(credentials), { mode: 0o600 });
	return owner;
}

function setup(options: { platform: NodeJS.Platform; ownerEnv?: string; authLink?: string }) {
	const root = mkdtempSync(join(tmpdir(), "linked-cli-owner-"));
	roots.push(root);
	const dori = agentDir(root, "dori-agent");
	if (options.authLink === undefined) writeFileSync(join(dori, "auth.json"), stored, { mode: 0o600 });
	else symlinkSync(options.authLink, join(dori, "auth.json"));
	overrideContinuityObservabilityBoundary({ log: (event) => logged.push(event) });
	overrideAuthLaneBoundary({
		createStore: () => AuthStorage.create(join(dori, "auth.json")),
		env: () => cliLaneEnv({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "/inherited/secure", ...envFor(options.ownerEnv) }),
		getAgentDir: () => dori,
		platform: () => options.platform,
	});
	return { root, dori };
}

function envFor(ownerEnv: string | undefined): Record<string, string> {
	return ownerEnv === undefined ? {} : { [OWNER_ENV]: ownerEnv };
}

async function turn(
	failure?: string,
): Promise<{ env: Record<string, string | undefined>; error?: unknown; spawns: number }> {
	const seen: Record<string, string | undefined>[] = [];
	const query: SdkQuery = (input) => {
		seen.push({ ...(input.options?.env ?? {}) });
		return {
			async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
				// Claude Code's refused refresh is a bare is_error result (senpi#5350); "Not logged in" also sends an assistant error.
				if (failure === NOT_LOGGED_IN) {
					yield {
						type: "assistant",
						message: { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: failure }] },
						error: "authentication_failed",
						parent_tool_use_id: null,
					} as unknown as SDKMessage;
				}
				yield {
					type: "result",
					subtype: "success",
					result: failure ?? "ok",
					...(failure === undefined ? {} : { is_error: true, terminal_reason: "api_error" }),
				} as SDKMessage;
			},
			async interrupt() {},
			close() {},
		};
	};
	try {
		for await (const _ of queryWithAuthLane({ prompt: "", query, buildOptions: () => ({}), providerSettings: {} })) {
			// drain
		}
	} catch (error) {
		return { env: seen[0] ?? {}, error, spawns: seen.length };
	}
	return { env: seen[0] ?? {}, spawns: seen.length };
}

describe("a linked Claude CLI account on macOS runs on the owner's login through the claude CLI", () => {
	it("names the owner's account dir from the launch environment, with no link and no token read", async () => {
		const { root, dori } = setup({ platform: "darwin" });
		const owner = ownerWithToken(root, "owner-agent");
		overrideAuthLaneBoundary({
			env: () => cliLaneEnv({ [OWNER_ENV]: owner, OMO_LINKED_SIGN_IN_OWNER_DIR: owner }),
		});

		const { env, error } = await turn();

		expect(error).toBeUndefined();
		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(accountDirFor(owner, slot.dirId));
		expect(env.CLAUDE_CONFIG_DIR).toBe(accountDirFor(dori, slot.dirId));
		expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		// The launch setting is the engine's own: the child learns the owner's dir only through the secure-store redirect.
		expect(env[OWNER_ENV]).toBeUndefined();
		expect(env.OMO_LINKED_SIGN_IN_OWNER_DIR).toBeUndefined();
	});

	it.each([
		[NOT_LOGGED_IN, "claude_linked_sign_in_missing"],
		[REFRESH_REFUSED, "claude_linked_sign_in_expired"],
	])(
		"an account linked only by the launch environment keeps reading %s as %s, storing no block",
		async (failure, code) => {
			const root = mkdtempSync(join(tmpdir(), "linked-cli-env-only-"));
			roots.push(root);
			const { dori } = setup({ platform: "darwin", ownerEnv: ownerWithToken(root, "owner-agent") });
			const storeBefore = readFileSync(join(dori, "auth.json"), "utf8");

			for (const attempt of [1, 2]) {
				const { error, spawns } = await turn(failure);
				const shown = withAuthGuidance(error, error instanceof Error ? error.message : String(error));
				expect({ attempt, spawns, linkedCode: shown.includes(code) }).toEqual({
					attempt,
					spawns: 1,
					linkedCode: true,
				});
			}
			expect(readFileSync(join(dori, "auth.json"), "utf8")).toBe(storeBefore);
		},
	);

	it("prefers the launch environment over an auth.json link to another agent dir", async () => {
		const root = mkdtempSync(join(tmpdir(), "linked-cli-pre-"));
		roots.push(root);
		const linkedOwner = ownerWithToken(root, "linked-owner");
		const declaredOwner = ownerWithToken(root, "declared-owner");
		setup({ platform: "darwin", ownerEnv: declaredOwner, authLink: join(linkedOwner, "auth.json") });

		const { env } = await turn();

		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(accountDirFor(declaredOwner, slot.dirId));
		expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
	});

	it("falls back to the link's own spelling, not its real path, when the environment names no owner", async () => {
		const root = mkdtempSync(join(tmpdir(), "linked-cli-spelling-"));
		roots.push(root);
		const realOwner = ownerWithToken(root, "real-owner");
		const aliasOwner = join(root, "owner-alias");
		symlinkSync(realOwner, aliasOwner);
		setup({ platform: "darwin", authLink: join(aliasOwner, "auth.json") });

		const { env } = await turn();

		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(accountDirFor(aliasOwner, slot.dirId));
		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).not.toBe(accountDirFor(realpathSync(aliasOwner), slot.dirId));
	});

	it("strips an inherited secure-store redirect when the account is not linked", async () => {
		const { dori } = setup({ platform: "darwin" });

		const { env } = await turn();

		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
		expect(env.CLAUDE_CONFIG_DIR).toBe(accountDirFor(dori, slot.dirId));
	});

	it.each([
		["a relative path", "owner-agent"],
		["an empty value", ""],
	])("ignores and logs %s in the launch environment", async (_label, value) => {
		setup({ platform: "darwin", ownerEnv: value });

		const { env } = await turn();

		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
		expect(logged).toContain("linked_sign_in_owner_dir_invalid");
	});

	it("falls back to the link when the launch environment is invalid", async () => {
		const root = mkdtempSync(join(tmpdir(), "linked-cli-invalid-"));
		roots.push(root);
		const owner = ownerWithToken(root, "owner-agent");
		setup({ platform: "darwin", ownerEnv: "relative/owner", authLink: join(owner, "auth.json") });

		const { env } = await turn();

		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(accountDirFor(owner, slot.dirId));
		expect(logged).toContain("linked_sign_in_owner_dir_invalid");
	});

	it.each([
		["finds no login", NOT_LOGGED_IN, "claude_linked_sign_in_missing"],
		["could not renew the login", REFRESH_REFUSED, "claude_linked_sign_in_expired"],
	])("names the owner's sign-in when Claude Code %s", async (_label, failure, code) => {
		const root = mkdtempSync(join(tmpdir(), "linked-cli-wording-"));
		roots.push(root);
		setup({ platform: "darwin", ownerEnv: ownerWithToken(root, "owner-agent") });

		const { error } = await turn(failure);
		const shown = withAuthGuidance(error, error instanceof Error ? error.message : String(error));

		expect(shown).toContain(code);
		expect(shown).not.toMatch(/\/login anthropic-subscription|keychain is locked/);
	});
});

describe("a linked Claude CLI account off macOS", () => {
	it("still runs on the owner's file-store token, from the launch environment as from a link", async () => {
		const root = mkdtempSync(join(tmpdir(), "linked-cli-linux-"));
		roots.push(root);
		const owner = ownerWithToken(root, "owner-agent");
		const { dori } = setup({ platform: "linux", ownerEnv: owner });

		const { env } = await turn();

		expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("owner-agent-access");
		expect(env.CLAUDE_CONFIG_DIR).toBe(accountDirFor(dori, slot.dirId));
		expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
	});
});
