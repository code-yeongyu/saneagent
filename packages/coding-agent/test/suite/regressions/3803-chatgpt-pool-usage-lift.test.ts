import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { getCredentialAccounts } from "../../../src/core/credential-accounts.ts";
import { listRotationSlots, streamWithCredentialRotation } from "../../../src/core/credential-pool/rotation-stream.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import gptAccountExtension from "../../../src/core/extensions/builtin/gpt-account.ts";
import { subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import {
	type UsageRefresher,
	serveSubscriptionUsageRefresh,
} from "../../../src/core/subscription-limits/usage-poller.ts";
import { createAccountCommandContext, registerCommand } from "../account-command-harness.ts";

// senpi#3803: a ChatGPT-subscription account blocked until a reset days away stays blocked after the user redeems a
// reset early. The account's own usage, read after the block was stored, is the evidence: under every limit, the pool
// uses the account again; still at a limit, the block stays. `/gpt-account try <id>` re-reads usage and clears the
// stored block only when that reading shows the account can serve.

const PROVIDER = "chatgpt-subscription";
const HOUR = 60 * 60_000;
const BLOCKED_AT = Date.now() - HOUR;
const THREE_DAYS = BLOCKED_AT + 3 * 24 * HOUR;

let dir: string;
let storage: AuthStorage;
let repository: CredentialSlotRepository;
let accounts: { a: string; b: string };
let run = 0;
let stopServing: (() => void) | undefined;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "issue-3803-"));
	storage = AuthStorage.create(join(dir, "auth.json"));
	repository = new CredentialSlotRepository(join(dir, "credential-pool-state.json"));
	// The usage store is process-wide: every test names its own accounts.
	run += 1;
	accounts = { a: `a-${run}`, b: `b-${run}` };
	await storage.modify(PROVIDER, async () => pooled());
});

afterEach(async () => {
	stopServing?.();
	stopServing = undefined;
	await rm(dir, { recursive: true, force: true });
});

/** Stands in for the poller: `read` runs where the forced re-read would fetch usage. */
function serveRefresh(read: () => Promise<void> = async () => {}): string[] {
	const calls: string[] = [];
	const refresher: UsageRefresher = async (provider) => {
		calls.push(provider);
		await read();
		return "refreshed";
	};
	stopServing = serveSubscriptionUsageRefresh(refresher);
	return calls;
}

function pooled(pinned?: string): PooledCredential {
	return {
		type: "api_key",
		key: "key-a",
		accounts: [
			{ name: accounts.a, key: "key-a", source: "login" },
			{ name: accounts.b, key: "key-b", source: "login" },
		],
		...(pinned === undefined ? {} : { pinned }),
	};
}

async function blockSlot(name: string, key: string): Promise<void> {
	const credentialRevision = await repository.storedCredentialRevision(PROVIDER, name, { key });
	await repository.mutateSlotState(PROVIDER, "stored", name, () => ({
		blockedUntil: THREE_DAYS,
		blockReason: "rate_limit",
		blockedAt: BLOCKED_AT,
		failureCount: 1,
		credentialRevision,
	}));
}

function reportUsage(account: string, usedPercent: number, at: number): void {
	subscriptionLimits.report(PROVIDER, account, {
		windows: [
			{
				id: "codex:secondary",
				label: "weekly",
				windowMinutes: 7 * 24 * 60,
				usedPercent,
				resetsAt: new Date(THREE_DAYS).toISOString(),
			},
		],
		reportedAt: new Date(at),
	});
}

function message(stopReason: "stop" | "error", errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-codex-responses",
		provider: PROVIDER,
		model: "gpt-5.1-codex",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: 0,
	};
}

async function* succeed(): AsyncGenerator<AssistantMessageEvent> {
	yield { type: "done", reason: "stop", message: message("stop") };
}

async function* rateLimited(): AsyncGenerator<AssistantMessageEvent> {
	yield { type: "error", reason: "error", error: message("error", "429 rate limited") };
}

function sources() {
	return { providerId: PROVIDER, credential: pooled(), env: () => undefined, repository };
}

async function blocked(name: string): Promise<boolean | undefined> {
	const listed = await getCredentialAccounts(storage, PROVIDER, {}, repository);
	return listed.find((account) => account.name === name)?.blocked;
}

async function serve(): Promise<string[]> {
	const served: string[] = [];
	const stream = streamWithCredentialRotation({
		sources: sources(),
		affinityKey: `session-3803-${run}`,
		runAttempt: (slot) => {
			served.push(slot.name);
			return succeed();
		},
	});
	for await (const _event of stream) {
		// drain
	}
	return served;
}

describe("a stale ChatGPT pool block yields to a newer usage reading (#3803)", () => {
	test("usage read after the block shows capacity: the block lifts and the next request uses the account", async () => {
		await blockSlot(accounts.a, "key-a");
		await blockSlot(accounts.b, "key-b");
		reportUsage(accounts.b, 0, BLOCKED_AT + 5 * 60_000);

		const listed = await listRotationSlots(sources());
		expect(listed.find((slot) => slot.name === accounts.b)?.blockedUntil).toBeUndefined();
		expect(await blocked(accounts.b)).toBe(false);
		expect(await blocked(accounts.a)).toBe(true);

		expect(await serve()).toEqual([accounts.b]);
		const after = await repository.listSlots(PROVIDER, "stored");
		expect(after[accounts.b]?.blockedUntil).toBeUndefined();
		expect(after[accounts.a]?.blockedUntil).toBe(THREE_DAYS);
	});

	test("a reading still at its limit keeps the block (no flapping)", async () => {
		await blockSlot(accounts.b, "key-b");
		reportUsage(accounts.b, 100, BLOCKED_AT + 5 * 60_000);

		const listed = await listRotationSlots(sources());
		expect(listed.find((slot) => slot.name === accounts.b)?.blockedUntil).toBe(THREE_DAYS);
		expect(await blocked(accounts.b)).toBe(true);
	});

	test("a reading taken before the block says nothing about it", async () => {
		await blockSlot(accounts.b, "key-b");
		reportUsage(accounts.b, 0, BLOCKED_AT - 5 * 60_000);

		expect(await blocked(accounts.b)).toBe(true);
	});

	// senpi#8341: a block stored before `blockedAt` existed cannot be compared with any reading, so it fails closed.
	test("a block stored without blockedAt is never lifted, by selection or by /gpt-account try", async () => {
		const credentialRevision = await repository.storedCredentialRevision(PROVIDER, accounts.b, { key: "key-b" });
		await repository.mutateSlotState(PROVIDER, "stored", accounts.b, () => ({
			blockedUntil: THREE_DAYS,
			blockReason: "rate_limit",
			failureCount: 1,
			credentialRevision,
		}));
		const fresh = () => reportUsage(accounts.b, 0, Date.now());
		fresh();

		const listed = await listRotationSlots(sources());
		expect(listed.find((slot) => slot.name === accounts.b)?.blockedUntil).toBe(THREE_DAYS);
		expect(await blocked(accounts.b)).toBe(true);

		serveRefresh(async () => fresh());
		const { ctx } = createAccountCommandContext(storage, dir);
		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		const after = (await repository.listSlots(PROVIDER, "stored"))[accounts.b];
		expect(after).toMatchObject({ blockReason: "rate_limit", blockedUntil: THREE_DAYS });
		expect(after?.blockedAt).toBeUndefined();
	});

	test("a rate-limit block records when it began, so a later reading can be compared with it", async () => {
		const stream = streamWithCredentialRotation({
			sources: { ...sources(), credential: pooled(accounts.a) },
			affinityKey: `session-3803-block-${run}`,
			runAttempt: (slot) => (slot.name === accounts.a ? rateLimited() : succeed()),
		});
		for await (const _event of stream) {
			// drain
		}
		const state = (await repository.listSlots(PROVIDER, "stored"))[accounts.a];
		expect(state?.blockReason).toBe("rate_limit");
		expect(typeof state?.blockedAt).toBe("number");
	});
});

describe("/gpt-account try re-checks a blocked account (#3803)", () => {
	test("clears the stored block when the account's usage shows it can serve", async () => {
		await blockSlot(accounts.b, "key-b");
		const refreshed = serveRefresh(async () => reportUsage(accounts.b, 0, BLOCKED_AT + 5 * 60_000));
		const { ctx, notices } = createAccountCommandContext(storage, dir);

		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		expect(refreshed).toEqual([PROVIDER]);
		expect((await repository.listSlots(PROVIDER, "stored"))[accounts.b]?.blockedUntil).toBeUndefined();
		expect(notices.at(-1)?.type).toBe("info");
		expect(notices.at(-1)?.message).toContain("can serve again");
	});

	test("keeps the block when the account is still at its limit", async () => {
		await blockSlot(accounts.b, "key-b");
		serveRefresh(async () => reportUsage(accounts.b, 100, BLOCKED_AT + 5 * 60_000));
		const { ctx, notices } = createAccountCommandContext(storage, dir);

		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		expect((await repository.listSlots(PROVIDER, "stored"))[accounts.b]?.blockedUntil).toBe(THREE_DAYS);
		expect(notices.at(-1)?.type).toBe("warning");
		expect(notices.at(-1)?.message).toContain("still at its limit");
	});

	// Review of #8276, finding 1: another request records a new rate-limit block after the usage reading and before
	// the lift's write. The reading predates that block, so it is no evidence against it: the block must survive and
	// the command must not report success.
	test("a block recorded after the usage reading survives the lift and the notice says so", async () => {
		await blockSlot(accounts.b, "key-b");
		const newerAt = BLOCKED_AT + 10 * 60_000;
		const newerUntil = THREE_DAYS + HOUR;
		const credentialRevision = await repository.storedCredentialRevision(PROVIDER, accounts.b, { key: "key-b" });
		serveRefresh(async () => {
			reportUsage(accounts.b, 0, BLOCKED_AT + 5 * 60_000);
			await repository.mutateSlotState(PROVIDER, "stored", accounts.b, () => ({
				blockedUntil: newerUntil,
				blockReason: "rate_limit",
				blockedAt: newerAt,
				failureCount: 1,
				credentialRevision,
			}));
		});
		const { ctx, notices } = createAccountCommandContext(storage, dir);

		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		const after = (await repository.listSlots(PROVIDER, "stored"))[accounts.b];
		expect(after).toMatchObject({ blockReason: "rate_limit", blockedAt: newerAt, blockedUntil: newerUntil });
		expect(notices.at(-1)?.type).toBe("warning");
		expect(notices.at(-1)?.message).toContain("hit a new rate limit after its usage was read");
	});

	// senpi#8341: a worker's re-read that its host never answered ends as `timed_out`; the block stays and the notice
	// names the timeout, not a reading that still shows the limit.
	test("a re-read that timed out keeps the block and the notice says so", async () => {
		await blockSlot(accounts.b, "key-b");
		stopServing = serveSubscriptionUsageRefresh(async () => "timed_out");
		const { ctx, notices } = createAccountCommandContext(storage, dir);

		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		expect((await repository.listSlots(PROVIDER, "stored"))[accounts.b]?.blockedUntil).toBe(THREE_DAYS);
		expect(notices.at(-1)?.type).toBe("warning");
		expect(notices.at(-1)?.message).toContain("got no answer in time");
	});

	test("where nothing can re-read usage, the block stays and the notice says why", async () => {
		await blockSlot(accounts.b, "key-b");
		reportUsage(accounts.b, 100, BLOCKED_AT + 5 * 60_000);
		const { ctx, notices } = createAccountCommandContext(storage, dir);

		await registerCommand("gpt-account", gptAccountExtension).handler(`try ${accounts.b}`, ctx);

		expect((await repository.listSlots(PROVIDER, "stored"))[accounts.b]?.blockedUntil).toBe(THREE_DAYS);
		expect(notices.at(-1)?.type).toBe("warning");
		expect(notices.at(-1)?.message).toContain("usage cannot be re-read in this mode");
	});
});
