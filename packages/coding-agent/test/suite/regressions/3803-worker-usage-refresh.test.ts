import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { USAGE_TIMEOUT_MS } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import {
	serveSubscriptionUsageRefresh,
	type UsageRefreshOutcome,
} from "../../../src/core/subscription-limits/usage-poller.ts";
import type { HostToSessionWorker, SessionWorkerToHost } from "../../../src/modes/rpc/session-worker-protocol.ts";
import { WorkerUsageRefresh } from "../../../src/modes/rpc/session-worker-usage-refresh.ts";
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

// senpi#8341: the isolate's request to its host had no deadline, so `/gpt-account try` (and a turn's re-read) hung
// when the host never answered. It now ends as `timed_out` after the usage read budget the host's own pass works under.
describe("the isolate's usage_refresh request is bounded (#8341)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("a host that never answers ends the request as timed_out at the usage read budget, and a late answer is ignored", async () => {
		vi.useFakeTimers();
		const sent: SessionWorkerToHost[] = [];
		const refresh = new WorkerUsageRefresh((message) => sent.push(message));
		let outcome: UsageRefreshOutcome | undefined;
		const request = refresh.request(PROVIDER).then((settled) => {
			outcome = settled;
		});
		expect(sent).toEqual([{ type: "usage_refresh", id: 0, provider: PROVIDER }]);

		await vi.advanceTimersByTimeAsync(USAGE_TIMEOUT_MS - 1);
		expect(outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		await request;
		expect(outcome).toBe("timed_out");

		refresh.settle(0, "refreshed");
		await Promise.resolve();
		expect(outcome).toBe("timed_out");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("an answer in time settles the request and clears its deadline", async () => {
		vi.useFakeTimers();
		const refresh = new WorkerUsageRefresh(() => {});
		const request = refresh.request(PROVIDER);
		expect(vi.getTimerCount()).toBe(1);

		refresh.settle(0, "refreshed");
		expect(await request).toBe("refreshed");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("the host goes away after receiving the request: the request still ends as timed_out", async () => {
		vi.useFakeTimers();
		const { port1: isolate, port2: host } = new MessageChannel();
		const received = new Promise<SessionWorkerToHost>((resolve) => host.once("message", resolve));
		const refresh = new WorkerUsageRefresh((message) => isolate.postMessage(message));
		isolate.on("message", (message: HostToSessionWorker) => {
			if (message.type === "usage_refreshed") refresh.settle(message.id, message.outcome);
		});
		try {
			const request = refresh.request(PROVIDER);
			expect(await received).toEqual({ type: "usage_refresh", id: 0, provider: PROVIDER });
			host.close();

			await vi.advanceTimersByTimeAsync(USAGE_TIMEOUT_MS);
			expect(await request).toBe("timed_out");
		} finally {
			isolate.close();
		}
	});
});
