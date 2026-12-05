import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, beforeEach, describe, expect, it, test } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { resetCredentialAccount } from "../../../src/core/credential-account-reset.ts";
import { CredentialFailoverError } from "../../../src/core/credential-pool/failover.ts";
import { type RotationSlot, streamWithCredentialRotation } from "../../../src/core/credential-pool/rotation-stream.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";

// senpi#5963: a new process reads every pooled account blocked by a rate limit from the pool's state file. The
// all-cooling probe sends one request to the account due back first only when that block ends within the hour;
// a reset hours away (a weekly or 5-hour limit) is refused locally, naming the accounts and the reset, so a loop
// that restarts processes never sends one request per restart (senpi#3131). An early lift is redeemed by the
// user's explicit `/account <provider> reset <id>`. Contract guarded: persisted pool health across processes.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const PROVIDER = "anthropic";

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
		api: "anthropic-messages",
		provider: PROVIDER,
		model: "claude-sonnet-4-5",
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

async function blockBoth(blockedUntil: number): Promise<void> {
	const repository = new CredentialSlotRepository(statePath);
	for (const [name, key] of [
		["a", "key-a"],
		["b", "key-b"],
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

/** One turn from a process that has only the state file: the slots each attempt went to, and the refusal if any. */
async function freshTurn(): Promise<{ served: string[]; refusal: unknown }> {
	const served: string[] = [];
	const stream = streamWithCredentialRotation({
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
	try {
		for await (const _event of stream) {
			// Drained only to run the turn.
		}
		return { served, refusal: undefined };
	} catch (error) {
		return { served, refusal: error };
	}
}

describe("a fresh process does not probe a pool whose limits reset far away (#5963)", () => {
	it.each([
		["five hours away", 5 * HOUR, 0],
		["just past the one-hour horizon", HOUR + 1, 0],
		["at the one-hour horizon", HOUR, 1],
		["a minute away", 60_000, 1],
	])("every account blocked %s (%i ms): %i requests", async (_label, resetIn, requests) => {
		await blockBoth(NOW + resetIn);

		const { served } = await freshTurn();

		expect(served).toHaveLength(requests);
	});

	test("the local refusal names each account and carries the reset", async () => {
		const resetsAt = NOW + 5 * HOUR;
		await blockBoth(resetsAt);

		const { served, refusal } = await freshTurn();

		expect(served).toEqual([]);
		if (!(refusal instanceof CredentialFailoverError)) throw new Error("expected a pool refusal");
		expect(refusal.retryAt).toBe(resetsAt);
		const iso = new Date(resetsAt).toISOString();
		expect(refusal.message).toContain(`a (rate_limit until`);
		expect(refusal.message).toContain(`b (rate_limit until`);
		expect(refusal.message).toContain(iso);
	});

	test("an explicit /account reset redeems an early lift: the next turn reaches that account and clears it", async () => {
		await blockBoth(NOW + 5 * HOUR);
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
