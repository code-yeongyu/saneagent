/**
 * senpi#8193 review follow-ups: a refresh run that never settles (a Keychain prompt nobody answers) is aborted at its
 * deadline, releases the refresh lock and refuses with a reason naming the Keychain; an unlinked owner's turn waits
 * out a refresh in flight before it spawns; and a linked engine reads and renews the owner's Keychain item under the
 * config dir spelling the owner's engine uses, not the resolved path (senpi#7968).
 * Security contract: no real Keychain or `~/.claude` is read (the Keychain is the fixture's fake; every dir is a temp dir).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	overrideAuthLaneBoundary,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { loginRefreshLockPath } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-owner-refresh.ts";
import { lockWithLossHandling } from "../../../src/core/file-lock.ts";
import {
	drain,
	linkedAccount,
	ownerAccount,
	removeLinkedFixtures,
	scriptedQuery,
} from "../../support/linked-claude-cli-fixture.ts";

afterEach(() => {
	resetAuthLaneBoundary();
	removeLinkedFixtures();
});

describe("the owner login refresh's deadline and lock (senpi#8193)", () => {
	it("aborts a refresh that never settles, releases the lock and names the Keychain in the refusal", async () => {
		const { ownerSeat, keychain } = linkedAccount({ seat: "dir" });
		keychain.read = { kind: "stale" };
		overrideAuthLaneBoundary({ ownerRefreshTimeoutMs: 1 });
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {}, { stalled: true });

		await expect(drain(query)).rejects.toThrow(/claude_linked_sign_in_unreadable: .*Keychain access/);

		expect(refreshes).toHaveLength(1);
		expect(refreshes[0]?.options.abortController?.signal.aborted).toBe(true);
		expect(turns).toEqual([]);
		const lockfilePath = await loginRefreshLockPath(ownerSeat);
		const next = await lockWithLossHandling(lockfilePath, { realpath: false, lockfilePath });
		await next.release();
	});

	it("starts an unlinked owner's turn only after the refresh holding its account dir's lock is done", async () => {
		const { ownerSeat } = ownerAccount();
		const lockfilePath = await loginRefreshLockPath(ownerSeat);
		const holder = await lockWithLossHandling(lockfilePath, { realpath: false, lockfilePath });
		let retry!: () => void;
		const retried = new Promise<void>((resolve) => {
			retry = resolve;
		});
		const waiting = new Promise<void>((resolve) => {
			overrideAuthLaneBoundary({
				sleep: () => {
					resolve();
					return retried;
				},
			});
		});
		const { query, turns } = scriptedQuery("no refresh in this test", () => {});

		const drained = drain(query);
		await Promise.race([
			waiting,
			drained.then(() => {
				throw new Error("the turn ran without waiting for the refresh lock");
			}),
		]);
		expect(turns).toEqual([]);
		await holder.release();
		retry();
		await drained;

		expect(turns.map(({ env }) => env.CLAUDE_CONFIG_DIR)).toEqual([ownerSeat]);
	});
});

describe("the owner's Keychain item under a symlinked agent dir parent (senpi#7968)", () => {
	it("renews the item named from the owner's spelling and runs the refresh under that spelling", async () => {
		const { ownerSeat, resolvedSeat, linkedSeat, keychain } = linkedAccount({
			seat: "dir",
			symlinkedOwnerParent: true,
		});
		expect(resolvedSeat).not.toBe(ownerSeat);
		keychain.read = { kind: "missing" };
		keychain.items.set(ownerSeat, { kind: "stale" });
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {
			keychain.items.set(ownerSeat, { kind: "token", accessToken: "owner-renewed" });
		});

		await drain(query);

		expect(refreshes.map(({ env }) => env.CLAUDE_CONFIG_DIR)).toEqual([ownerSeat]);
		expect(turns.map(({ env }) => [env.CLAUDE_CONFIG_DIR, env.CLAUDE_CODE_OAUTH_TOKEN])).toEqual([
			[linkedSeat, "owner-renewed"],
		]);
	});

	it("falls back to the item named from the resolved path when the owner's spelling has none", async () => {
		const { ownerSeat, resolvedSeat, keychain } = linkedAccount({ seat: "dir", symlinkedOwnerParent: true });
		keychain.read = { kind: "missing" };
		keychain.items.set(resolvedSeat, { kind: "token", accessToken: "owner-resolved" });
		const { query, turns } = scriptedQuery(ownerSeat, () => {});

		await drain(query);

		expect(keychain.lookups).toEqual([ownerSeat, resolvedSeat]);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["owner-resolved"]);
	});

	it("reports no sign-in only when neither spelling has an item", async () => {
		const { ownerSeat, resolvedSeat, keychain } = linkedAccount({ seat: "dir", symlinkedOwnerParent: true });
		keychain.read = { kind: "missing" };
		const { query, refreshes, turns } = scriptedQuery(ownerSeat, () => {});

		await expect(drain(query)).rejects.toThrow(/claude_linked_sign_in_missing/);
		expect(keychain.lookups).toEqual([ownerSeat, resolvedSeat]);
		expect([...refreshes, ...turns]).toEqual([]);
	});
});
