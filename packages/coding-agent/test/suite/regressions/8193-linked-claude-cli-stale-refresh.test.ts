/**
 * senpi#8193: a Claude CLI account served from a linked sign-in store whose owner's access token has expired is
 * renewed once by the claude CLI inside the owner's own store, and the turn then runs on the renewed token in the
 * linked agent dir's own config dir. The refresh run writes no session (`--no-session-persistence`) and loads none of
 * the owner's settings, is serialized per owner account dir with a re-read under the lock, and keeps the
 * inherited-credential check (senpi#4436). A missing or unreadable login still refuses before anything is spawned.
 * Security contract: no real Keychain or `~/.claude` is read (the Keychain reader is a fake; every dir is a temp dir).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import type { ClaudeCliKeychainRead } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import { loginRefreshLockPath } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-owner-refresh.ts";
import type {
	Options,
	SDKMessage,
	SdkQuery,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { lockWithLossHandling } from "../../../src/core/file-lock.ts";
import { cliLaneEnv, cliSlot } from "../../support/claude-cli-test-slots.ts";

const keychain = vi.hoisted(() => ({
	read: undefined as ClaudeCliKeychainRead | undefined,
	afterRead: undefined as (() => void) | undefined,
}));
vi.mock("../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts", () => ({
	readClaudeCliKeychainToken: async () => {
		const read = keychain.read;
		keychain.afterRead?.();
		return read;
	},
}));

const NOW = 1_800_000_000_000;
const roots: string[] = [];
beforeEach(() => {
	keychain.read = undefined;
	keychain.afterRead = undefined;
});
afterEach(() => {
	resetAuthLaneBoundary();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function linkedAccount(options: { seat: "dir" | "none" }) {
	const slot = cliSlot("owner");
	const root = mkdtempSync(join(tmpdir(), "linked-stale-"));
	roots.push(root);
	const owner = join(root, "owner-agent");
	const linked = join(root, "linked-agent");
	mkdirSync(owner, { mode: 0o700 });
	mkdirSync(linked, { mode: 0o700 });
	writeFileSync(
		join(owner, "auth.json"),
		JSON.stringify({ "anthropic-subscription": addAccount(emptyCredential(), slot) }),
	);
	symlinkSync(join(owner, "auth.json"), join(linked, "auth.json"));
	const ownerSeat = accountDirFor(owner, slot.dirId);
	if (options.seat === "dir") mkdirSync(ownerSeat, { recursive: true, mode: 0o700 });
	overrideAuthLaneBoundary({
		createStore: () => AuthStorage.create(join(linked, "auth.json")),
		env: () => cliLaneEnv(),
		getAgentDir: () => linked,
		now: () => NOW,
	});
	const writeLogin = (accessToken: string, expiresAt: number) =>
		writeFileSync(
			join(ownerSeat, ".credentials.json"),
			JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }),
		);
	return { root, ownerSeat, linkedSeat: accountDirFor(linked, slot.dirId), writeLogin };
}

const ownLogin = { apiProvider: "firstParty", tokenSource: "claude.ai", apiKeySource: "none" };

type Spawn = { readonly options: Options; readonly env: Record<string, string | undefined> };

/** Spawns whose config dir is the owner's are refresh runs; `onRefresh` plays the CLI renewing the owner's login. */
function scriptedQuery(ownerSeat: string, onRefresh: () => void, account: Record<string, unknown> = ownLogin) {
	const refreshes: Spawn[] = [];
	const turns: Spawn[] = [];
	const query: SdkQuery = (input) => {
		const spawn = { options: input.options ?? {}, env: { ...(input.options?.env ?? {}) } };
		const refresh = spawn.env.CLAUDE_CONFIG_DIR === ownerSeat;
		(refresh ? refreshes : turns).push(spawn);
		return {
			initializationResult: async () => ({ account }),
			async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
				if (refresh) onRefresh();
				yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
			},
			async interrupt() {},
			close() {},
		} as unknown as ReturnType<SdkQuery>;
	};
	return { query, refreshes, turns };
}

async function drain(query: SdkQuery): Promise<void> {
	for await (const _ of queryWithAuthLane({
		prompt: "",
		query,
		buildOptions: () => ({ model: "claude-test" }),
		providerSettings: {},
	})) {
		// drain
	}
}

describe("a linked Claude CLI account whose owner's access token has expired (senpi#8193)", () => {
	it("has the CLI renew an expired file-store login in the owner's dir, then runs the turn on the renewed token", async () => {
		const { ownerSeat, linkedSeat, writeLogin } = linkedAccount({ seat: "dir" });
		writeLogin("owner-expired", NOW - 1);
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => writeLogin("owner-renewed", NOW + 3_600_000));

		await drain(query);

		expect(refreshes).toHaveLength(1);
		const refresh = refreshes[0];
		expect(refresh?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		expect(refresh?.options).toMatchObject({
			persistSession: false,
			settingSources: [],
			strictMcpConfig: true,
			tools: [],
			maxTurns: 1,
			cwd: linkedSeat,
		});
		expect(turns.map(({ env }) => [env.CLAUDE_CONFIG_DIR, env.CLAUDE_CODE_OAUTH_TOKEN])).toEqual([
			[linkedSeat, "owner-renewed"],
		]);
	});

	it("has the CLI renew a stale macOS Keychain login, then runs the turn on the renewed token", async () => {
		const { ownerSeat, linkedSeat } = linkedAccount({ seat: "dir" });
		keychain.read = { kind: "stale" };
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {
			keychain.read = { kind: "token", accessToken: "owner-renewed" };
		});

		await drain(query);

		expect(refreshes).toHaveLength(1);
		expect(turns.map(({ env }) => [env.CLAUDE_CONFIG_DIR, env.CLAUDE_CODE_OAUTH_TOKEN])).toEqual([
			[linkedSeat, "owner-renewed"],
		]);
	});

	it("renews once for turns that find the login stale at the same time: the second re-reads it under the lock", async () => {
		const { ownerSeat, writeLogin } = linkedAccount({ seat: "dir" });
		writeLogin("owner-expired", NOW - 1);
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => writeLogin("owner-renewed", NOW + 3_600_000));

		await Promise.all([drain(query), drain(query)]);

		expect(refreshes).toHaveLength(1);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["owner-renewed", "owner-renewed"]);
	});

	it("uses a login another lock holder renewed instead of sending the owner's refresh token again", async () => {
		const { ownerSeat } = linkedAccount({ seat: "dir" });
		const lockfilePath = await loginRefreshLockPath(ownerSeat);
		const holder = await lockWithLossHandling(lockfilePath, { realpath: false, lockfilePath });
		const readStale = new Promise<void>((resolve) => {
			keychain.read = { kind: "stale" };
			keychain.afterRead = () => {
				keychain.afterRead = undefined;
				resolve();
			};
		});
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {
			keychain.read = { kind: "token", accessToken: "refreshed-twice" };
		});

		const drained = drain(query);
		await readStale;
		keychain.read = { kind: "token", accessToken: "renewed-by-holder" };
		await holder.release();
		await drained;

		expect(refreshes).toEqual([]);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["renewed-by-holder"]);
	});

	it("refuses when the refresh run reports an inherited credential instead of the owner's login", async () => {
		const { ownerSeat, writeLogin } = linkedAccount({ seat: "dir" });
		writeLogin("owner-expired", NOW - 1);
		const { query, turns } = scriptedQuery(ownerSeat, () => {}, {
			...ownLogin,
			tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
		});

		await expect(drain(query)).rejects.toThrow(/ClaudeCliTokenSourceLeak/);
		expect(turns).toEqual([]);
	});

	it("asks for a fresh sign-in when the CLI could not renew the login", async () => {
		const { ownerSeat, writeLogin } = linkedAccount({ seat: "dir" });
		writeLogin("owner-expired", NOW - 1);
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {});

		await expect(drain(query)).rejects.toThrow(/claude_sign_in_required/);
		expect(refreshes).toHaveLength(1);
		expect(turns).toEqual([]);
	});

	it.each([
		["the Keychain holds no login", "dir", { kind: "missing" }, /claude_linked_sign_in_missing/],
		["the Keychain refuses the read", "dir", { kind: "unreadable" }, /claude_linked_sign_in_unreadable/],
		["the stale login has no owner account dir", "none", { kind: "stale" }, /claude_linked_sign_in_missing/],
		["no credential file exists off macOS", "dir", undefined, /claude_sign_in_required/],
	] as const)("refuses before spawning anything when %s", async (_case, seat, read, refusal) => {
		const { ownerSeat } = linkedAccount({ seat });
		keychain.read = read;
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {});

		await expect(drain(query)).rejects.toThrow(refusal);
		expect([...refreshes, ...turns]).toEqual([]);
	});

	it("never follows a credential file linked in from elsewhere, even an expired one", async () => {
		const { root, ownerSeat } = linkedAccount({ seat: "dir" });
		writeFileSync(
			join(root, "elsewhere.json"),
			JSON.stringify({ claudeAiOauth: { accessToken: "x", expiresAt: 1 } }),
		);
		symlinkSync(join(root, "elsewhere.json"), join(ownerSeat, ".credentials.json"));
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {});

		await expect(drain(query)).rejects.toThrow(/claude_sign_in_required/);
		expect([...refreshes, ...turns]).toEqual([]);
	});
});
