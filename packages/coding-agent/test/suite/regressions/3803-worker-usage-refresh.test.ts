import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { serveSubscriptionUsageRefresh } from "../../../src/core/subscription-limits/usage-poller.ts";
import { workerAcceptanceHost } from "./4272-worker-acceptance-support.ts";

// senpi#3803 (review of #8276, finding 2): `/gpt-account try` in an RPC session worker must re-read usage. The poller
// runs on the host, so the isolate forwards the refresh there; the host's reading reaches the isolate's store through
// the limit mirror before the forwarded call resolves, and the isolate lifts the block on it. Before the fix the
// isolate's refresh was a no-op and the command judged the block on whatever stale reading it already held.

const PROVIDER = "chatgpt-subscription";
const HOUR = 60 * 60_000;

it("a worker session's `/gpt-account try` re-reads usage through the host and lifts the block", async () => {
	const host = await workerAcceptanceHost();
	const account = `worker-try-${process.pid}`;
	const agentDir = join(host.dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const storage = AuthStorage.create(join(agentDir, "auth.json"));
	await storage.modify(PROVIDER, async () => ({
		type: "api_key",
		key: "key-w",
		accounts: [{ name: account, key: "key-w", source: "login" }],
	}));
	const repository = new CredentialSlotRepository(join(agentDir, "credential-pool-state.json"));
	const blockedAt = Date.now() - HOUR;
	const credentialRevision = await repository.storedCredentialRevision(PROVIDER, account, { key: "key-w" });
	await repository.mutateSlotState(PROVIDER, "stored", account, () => ({
		blockedUntil: blockedAt + 3 * 24 * HOUR,
		blockReason: "rate_limit",
		blockedAt,
		failureCount: 1,
		credentialRevision,
	}));
	const refreshed: string[] = [];
	const stopServing = serveSubscriptionUsageRefresh(async (provider) => {
		refreshed.push(provider);
		subscriptionLimits.report(PROVIDER, account, {
			windows: [{ id: "codex:secondary", label: "weekly", windowMinutes: 7 * 24 * 60, usedPercent: 0 }],
			reportedAt: new Date(),
		});
		return "refreshed";
	});
	try {
		const { sessionId } = await host.open();
		const notice = host.next(
			"try notice",
			(record) =>
				record.type === "extension_ui_request" &&
				record.method === "notify" &&
				String(record.message).includes(account),
		);
		expect((await host.request({ type: "prompt", sessionId, message: `/gpt-account try ${account}` })).success).toBe(
			true,
		);

		expect((await notice).message).toContain("can serve again");
		expect(refreshed).toEqual([PROVIDER]);
		expect((await repository.listSlots(PROVIDER, "stored"))[account]?.blockedUntil).toBeUndefined();
		expect(host.failures).toEqual([]);
	} finally {
		stopServing();
		await host.dispose();
	}
});
