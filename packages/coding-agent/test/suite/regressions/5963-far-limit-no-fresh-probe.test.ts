import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { resetCredentialAccount } from "../../../src/core/credential-account-reset.ts";
import { CredentialFailoverError, noSlotsError, type RunSlot } from "../../../src/core/credential-pool/failover.ts";
import {
	type RotationSlot,
	sha256SlotHasher,
	streamWithCredentialRotation,
} from "../../../src/core/credential-pool/rotation-stream.ts";
import { selectSessionSlot } from "../../../src/core/credential-pool/session-slot.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#5963: a new process reads every pooled account blocked by a rate limit from the pool's state file. The
// all-cooling probe sends one request to the account due back first only when that block ends within the hour;
// a reset hours away (a weekly or 5-hour limit) is refused locally, naming the accounts, the reset and the
// `/account <provider> reset <id>` step that redeems a limit lifted early, so a loop that restarts processes never
// sends one request per restart (senpi#3131). The refusal names its reset as the session's retry-after marker, so
// the turn ends at once instead of spending the retry budget on local refusals (as senpi#6727).
// Contract guarded: persisted pool health across processes.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const PROVIDER = "anthropic";

const MODEL: Model<Api> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: PROVIDER,
	baseUrl: "http://pool.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

let dir: string;
let statePath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "issue-5963-"));
	statePath = join(dir, "credential-pool-state.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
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

function done(): AssistantMessageEvent {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: MODEL.api,
		provider: PROVIDER,
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	return { type: "done", reason: "stop", message };
}

async function blockAccounts(untilA: number, untilB: number = untilA): Promise<void> {
	const repository = new CredentialSlotRepository(statePath);
	for (const [name, key, blockedUntil] of [
		["a", "key-a", untilA],
		["b", "key-b", untilB],
	] as const) {
		const credentialRevision = await repository.storedCredentialRevision(PROVIDER, name, { key });
		await repository.mutateSlotState(PROVIDER, "stored", name, () => ({
			blockedUntil,
			blockReason: "rate_limit",
			failureCount: 3,
			credentialRevision,
		}));
	}
}

/** A turn from a process that has only the state file: its rotation stream, recording each attempt's slot. */
function freshStream(served: string[]): AsyncGenerator<AssistantMessageEvent> {
	return streamWithCredentialRotation({
		sources: {
			providerId: PROVIDER,
			credential: pooled(),
			env: () => undefined,
			repository: new CredentialSlotRepository(statePath),
			now: () => NOW,
		},
		affinityKey: "session-5963",
		runAttempt: async function* (slot: RotationSlot) {
			served.push(slot.name);
			yield done();
		},
	});
}

async function freshTurn(): Promise<{ served: string[]; refusal: unknown }> {
	const served: string[] = [];
	try {
		for await (const _event of freshStream(served)) {
			// Drained only to run the turn.
		}
		return { served, refusal: undefined };
	} catch (error) {
		return { served, refusal: error };
	}
}

async function freshRefusal(): Promise<CredentialFailoverError> {
	const { served, refusal } = await freshTurn();
	expect(served).toEqual([]);
	if (!(refusal instanceof CredentialFailoverError)) throw new Error("expected a pool refusal");
	return refusal;
}

describe("a fresh process does not probe a pool whose limits reset far away (#5963)", () => {
	it.each([
		["five hours away", 5 * HOUR, 0],
		["just past the one-hour horizon", HOUR + 1, 0],
		["at the one-hour horizon", HOUR, 1],
		["a minute away", 60_000, 1],
	])("every account blocked %s (%i ms): %i requests", async (_label, resetIn, requests) => {
		await blockAccounts(NOW + resetIn);

		const { served } = await freshTurn();

		expect(served).toHaveLength(requests);
	});

	test("the local refusal names each account, carries the reset, and offers the reset step", async () => {
		const resetsAt = NOW + 5 * HOUR;
		await blockAccounts(resetsAt);

		const refusal = await freshRefusal();

		expect(refusal.retryAt).toBe(resetsAt);
		expect(refusal.message).toContain("a (rate_limit until");
		expect(refusal.message).toContain("b (rate_limit until");
		expect(refusal.message).toContain(new Date(resetsAt).toISOString());
		expect(refusal.message).toContain("/account anthropic reset a");
	});

	test("the reset step names the account due back first when the resets differ", async () => {
		await blockAccounts(NOW + 10 * HOUR, NOW + 5 * HOUR);

		const refusal = await freshRefusal();

		expect(refusal.message).toContain("/account anthropic reset b");
		expect(refusal.message).not.toContain("/account anthropic reset a");
	});

	it.each<[string, readonly RunSlot[], string | undefined]>([
		["no provider is known", [{ name: "a", blockReason: "rate_limit", blockedUntil: NOW + 5 * HOUR }], undefined],
		[
			"the account due back first returns within the hour",
			[
				{ name: "a", blockReason: "rate_limit", blockedUntil: NOW + 30 * 60_000 },
				{ name: "b", blockReason: "rate_limit", blockedUntil: NOW + 5 * HOUR },
			],
			PROVIDER,
		],
		["no account is rate-limited", [{ name: "a", blockReason: "account_disabled" }], PROVIDER],
	])("the refusal offers no reset step when %s", (_label, slots, providerId) => {
		expect(noSlotsError(slots, NOW, providerId).message).not.toContain("/account");
	});

	test("an explicit /account reset redeems an early lift: the next turn reaches that account and clears it", async () => {
		await blockAccounts(NOW + 5 * HOUR);
		const repository = new CredentialSlotRepository(statePath);

		await resetCredentialAccount(AuthStorage.inMemory({ [PROVIDER]: pooled() }), PROVIDER, "a", {}, repository);
		const { served, refusal } = await freshTurn();

		expect(refusal).toBeUndefined();
		expect(served).toEqual(["a"]);
		const health = await new CredentialSlotRepository(statePath).listSlots(PROVIDER, "stored");
		expect(health.a?.blockedUntil).toBeUndefined();
		expect(health.b?.blockedUntil).toBe(NOW + 5 * HOUR);
	});
});

describe("an auxiliary request reads the same horizon (#5963, senpi#3924)", () => {
	const policy = { affinityKey: "session-5963", useAffinity: false, hasher: sha256SlotHasher };

	function slots(untilA: number, untilB: number): RotationSlot[] {
		return [
			{ name: "a", lane: "stored", blockReason: "rate_limit", blockedUntil: untilA },
			{ name: "b", lane: "stored", blockReason: "rate_limit", blockedUntil: untilB },
		];
	}

	test("a pool blocked hours away throws the stream's refusal with its reset step", () => {
		let refusal: unknown;
		try {
			selectSessionSlot(slots(NOW + 10 * HOUR, NOW + 5 * HOUR), policy, NOW, PROVIDER);
		} catch (error) {
			refusal = error;
		}

		if (!(refusal instanceof CredentialFailoverError)) throw new Error("expected a pool refusal");
		expect(refusal.retryAt).toBe(NOW + 5 * HOUR);
		expect(refusal.message).toContain("/account anthropic reset b");
	});

	test("a pool due back within the hour resolves to the account due back first", () => {
		expect(selectSessionSlot(slots(NOW + 50 * 60_000, NOW + 20 * 60_000), policy, NOW, PROVIDER)?.name).toBe("b");
	});
});

describe("the session ends the turn on a far-off local refusal instead of retrying (#5963, as senpi#6727)", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.useRealTimers();
	});

	test("zero retries, one refusal naming the accounts", async () => {
		await blockAccounts(NOW + 5 * HOUR);
		const served: string[] = [];
		const refused = await lazyStream(MODEL, async () => freshStream(served)).result();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 5, baseDelayMs: 1 }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		harness.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "error", errorMessage: refused.errorMessage }),
				providerDiagnostic: refused.providerDiagnostic,
			},
		]);

		await harness.session.prompt("hello");

		expect(served).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		const ends = harness.eventsOfType("auto_retry_end");
		expect(ends).toMatchObject([{ success: false, attempt: 0 }]);
		expect(ends[0]?.finalError).toContain("a (rate_limit until");
	});
});
