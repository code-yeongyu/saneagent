/**
 * senpi#8193: a Claude CLI account served from a linked sign-in store whose owner's access token has expired is
 * renewed once by the claude CLI inside the owner's own store, and the turn then runs on the renewed token in the
 * linked agent dir's own config dir. The refresh run writes no session (`--no-session-persistence`) and loads none of
 * the owner's settings, is serialized per owner account dir with a re-read under the lock, and keeps the
 * inherited-credential check (senpi#4436). A missing or unreadable login still refuses before anything is spawned.
 * Security contract: no real Keychain or `~/.claude` is read (the Keychain is the fixture's fake; every dir is a temp dir).
 */
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetAuthLaneBoundary } from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { loginRefreshLockPath } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-owner-refresh.ts";
import { lockWithLossHandling } from "../../../src/core/file-lock.ts";
import {
	drain,
	linkedAccount,
	NOW,
	ownLogin,
	removeLinkedFixtures,
	scriptedQuery,
} from "../../support/linked-claude-cli-fixture.ts";

afterEach(() => {
	resetAuthLaneBoundary();
	removeLinkedFixtures();
});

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
		const { ownerSeat, linkedSeat, keychain } = linkedAccount({ seat: "dir" });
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
		const { ownerSeat, keychain } = linkedAccount({ seat: "dir" });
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
			account: { ...ownLogin, tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" },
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
		[
			"the expired login has no owner account dir to renew it in",
			"none",
			{ kind: "stale" },
			/claude_sign_in_required/,
		],
		["no credential file exists off macOS", "dir", undefined, /claude_sign_in_required/],
	] as const)("refuses before spawning anything when %s", async (_case, seat, read, refusal) => {
		const { ownerSeat, keychain } = linkedAccount({ seat });
		keychain.read = read;
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {});

		await expect(drain(query)).rejects.toThrow(refusal);
		expect([...refreshes, ...turns]).toEqual([]);
	});

	it("refuses a credential file linked in from elsewhere as unreadable, never falling back to a stale Keychain login", async () => {
		const { root, ownerSeat, keychain } = linkedAccount({ seat: "dir" });
		writeFileSync(
			join(root, "elsewhere.json"),
			JSON.stringify({ claudeAiOauth: { accessToken: "x", expiresAt: 1 } }),
		);
		symlinkSync(join(root, "elsewhere.json"), join(ownerSeat, ".credentials.json"));
		keychain.read = { kind: "stale" };
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {
			keychain.read = { kind: "token", accessToken: "renewed-past-a-rejected-link" };
		});

		await expect(drain(query)).rejects.toThrow(/claude_linked_sign_in_unreadable/);
		expect(refreshes).toEqual([]);
		expect(turns).toEqual([]);
		expect(keychain.lookups).toEqual([]);
	});
});
