import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { resetCredentialAccount } from "../../../src/core/credential-account-reset.ts";
import { getCredentialAccounts } from "../../../src/core/credential-accounts.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { subscribeProviderAccountEvents } from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import { emptyCredential } from "../../../src/core/extensions/builtin/cursor-cli-oauth/accounts.ts";

const FAR_FUTURE = 4_102_444_800_000;

let dir: string;
let repository: CredentialSlotRepository;
let storage: AuthStorage;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pool-reset-3285-"));
	repository = new CredentialSlotRepository(join(dir, "credential-pool-state.json"));
	storage = AuthStorage.create(join(dir, "auth.json"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function pooled(): PooledCredential {
	return {
		type: "api_key",
		key: "key-a",
		accounts: [
			{ name: "a", key: "key-a", source: "login" },
			{ name: "b", key: "key-b", source: "login" },
		],
	};
}

async function blocked(name: string, provider = "test"): Promise<boolean | undefined> {
	const accounts = await getCredentialAccounts(storage, provider, {}, repository);
	return accounts.find((account) => account.name === name)?.blocked;
}

async function seedBlock(slot: string, key: string): Promise<void> {
	const credentialRevision = await repository.storedCredentialRevision("test", slot, { key });
	await repository.mutateSlotState("test", "stored", slot, () => ({
		blockedUntil: FAR_FUTURE,
		blockReason: "rate_limit",
		failureCount: 1,
		credentialRevision,
	}));
}

describe("an account's cooldown can be cleared on request (senpi#3285)", () => {
	// senpi#4884: a failed reset must leave no cleared-but-unannounced state. auth.json is written first, so a failure
	// there changes nothing: the sidecar block stays and nothing is announced (docs/rpc.md).
	test("a failed auth.json write leaves the sidecar block and announces nothing", async () => {
		await storage.modify("test", async () => pooled());
		await seedBlock("b", "key-b");
		const events: unknown[] = [];
		const unsubscribe = subscribeProviderAccountEvents((event) => events.push(event));
		vi.spyOn(storage, "modify").mockRejectedValueOnce(new Error("auth.json write failed"));
		try {
			await expect(resetCredentialAccount(storage, "test", "b", {}, repository)).rejects.toThrow(
				"auth.json write failed",
			);
		} finally {
			unsubscribe();
			vi.restoreAllMocks();
		}
		expect(await blocked("b")).toBe(true);
		expect(events).toEqual([]);
	});

	// Review of #7329: a failed reset must never undo an overlapping reset that succeeded.
	test("a reset that fails after an overlapping reset succeeded leaves the successful reset in place", async () => {
		await storage.modify("test", async () => pooled());
		await seedBlock("b", "key-b");
		const events: unknown[] = [];
		const unsubscribe = subscribeProviderAccountEvents((event) => events.push(event));
		const modify = storage.modify.bind(storage);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(storage, "modify")
			.mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				throw new Error("auth.json write failed");
			})
			.mockImplementation(modify);
		try {
			// A reaches its auth.json write and holds there; B runs to completion meanwhile.
			const first = resetCredentialAccount(storage, "test", "b", {}, repository);
			await entered.promise;
			await resetCredentialAccount(storage, "test", "b", {}, repository);
			release.resolve();
			await expect(first).rejects.toThrow("auth.json write failed");
		} finally {
			unsubscribe();
			vi.restoreAllMocks();
		}
		expect(await blocked("b")).toBe(false);
		expect(events).toEqual([{ type: "accounts_changed", provider: "test", remedy: "reset" }]);
	});

	test("reset clears the sidecar exclusion so the account is listed available again", async () => {
		await storage.modify("test", async () => pooled());
		await seedBlock("b", "key-b");
		expect(await blocked("b")).toBe(true);

		await resetCredentialAccount(storage, "test", "b", {}, repository);

		expect(await blocked("b")).toBe(false);
	});

	test("reset clears a block a provider lane stored on the account itself", async () => {
		// Cursor actually selects from auth.json block fields; the generic pool does not (senpi#4885).
		const provider = "cursor-cli-oauth";
		await storage.modify(provider, async () => ({
			...emptyCredential(),
			accounts: [
				{ name: "a", access: "fake-a", refresh: "fake-r", expires: FAR_FUTURE, source: "login" },
				{
					name: "b",
					access: "fake-b",
					refresh: "fake-s",
					expires: FAR_FUTURE,
					source: "login",
					blockReason: "auth_error",
					blockedUntil: FAR_FUTURE,
				},
			],
		}));
		expect(await blocked("b", provider)).toBe(true);

		await resetCredentialAccount(storage, provider, "b", {}, repository);

		expect(await blocked("b", provider)).toBe(false);
		expect(readFileSync(join(dir, "auth.json"), "utf-8")).not.toContain("auth_error");
	});

	test("reset refuses an unknown account", async () => {
		await storage.modify("test", async () => pooled());

		await expect(resetCredentialAccount(storage, "test", "missing", {}, repository)).rejects.toThrow(
			"Provider account not found: missing",
		);
	});

	test("the slash-command default still resets all health for the named account", async () => {
		const modelBlocks = { limited: { blockedUntil: FAR_FUTURE } };
		await storage.modify("test", async () => ({
			...pooled(),
			slotState: { b: { blockReason: "rate_limit", modelBlocks } },
			accounts: [{ name: "b", key: "key-b", modelBlocks }],
		}));
		await repository.mutateSlotState("test", "stored", "b", () => ({
			blockReason: "rate_limit",
			blockedUntil: FAR_FUTURE,
			modelBlocks,
			lease: { id: "probe", expiresAt: FAR_FUTURE },
		}));

		await resetCredentialAccount(storage, "test", "b", {}, repository);

		expect((await repository.listSlots("test", "stored")).b).toBeUndefined();
		const saved = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
		expect(saved.test.accounts).toEqual([{ name: "b", key: "key-b" }]);
		expect(saved.test.slotState).toEqual({});
	});
});
