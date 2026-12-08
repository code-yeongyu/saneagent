/**
 * senpi#4672: a request the account pool refuses locally, or a classified SDK failure, ends the turn with a
 * provider diagnostic, so agent_end reports a category (and the soonest retry) instead of `unknown`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { providerFailureOf } from "../../../src/core/provider-failure.ts";
import type { AccountSlot } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	AllAccountsBlockedError,
	selectAccount,
} from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { classifySdkError } from "../../../src/core/extensions/builtin/anthropic-subscription/errors.ts";
import { ClassifiedSdkError } from "../../../src/core/extensions/builtin/anthropic-subscription/failover.ts";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
	type SdkQuery,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";

const SOONEST = Date.parse("2026-10-28T13:08:45.000Z");

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

function failingQuery(error: unknown): SdkQuery {
	return () => ({
		async *[Symbol.asyncIterator]() {
			yield* [];
			throw error;
		},
		async interrupt() {},
		close() {},
	});
}

async function failedTurn(error: unknown) {
	overrideSdkBoundary({ query: failingQuery(error) });
	const message = await streamAnthropicSubscription(model, { messages: [] }, { cwd: process.cwd() }).result();
	return providerFailureOf([message]);
}

afterEach(() => resetSdkBoundary());

/** A pool every remaining account of which waits on a rate limit until SOONEST (senpi#3975). */
function rateLimitedPool(): AllAccountsBlockedError {
	return new AllAccountsBlockedError(SOONEST, undefined, undefined, undefined, [], SOONEST);
}

function account(name: string, index: number, blockedUntil: number, blockReason: string): AccountSlot {
	return {
		name,
		source: "login",
		store: "claude-cli",
		dirId: index.toString(16).padStart(32, "0"),
		blockedUntil,
		blockReason,
	};
}

function refusalOf(accounts: readonly AccountSlot[], now: number): unknown {
	try {
		return selectAccount(accounts, { now, model: model.id });
	} catch (error) {
		return error;
	}
}

describe("a refused account pool is a classified failure (senpi#4672)", () => {
	it("reports a pool waiting on a limit as rate_limit with the soonest retry", async () => {
		const failure = await failedTurn(rateLimitedPool());

		expect(failure?.category).not.toBe("unknown");
		expect(failure).toMatchObject({ category: "rate_limit", code: "account_pool_blocked", resetsAt: SOONEST });
	});

	it("finds a pool refusal carried as the cause of a wrapping failure", async () => {
		const wrapped = new Error("rate_limit", {
			cause: new Error("context", { cause: rateLimitedPool() }),
		});

		expect(await failedTurn(wrapped)).toMatchObject({
			category: "rate_limit",
			code: "account_pool_blocked",
			resetsAt: SOONEST,
		});
	});

	it("does not report a pool held by billing or an unknown block as a rate limit (senpi#3975)", async () => {
		const billing = refusalOf([account("a", 0, SOONEST, "billing"), account("b", 1, SOONEST, "billing")], 0);
		const unknown = new AllAccountsBlockedError(SOONEST);

		// senpi#8286: a billing pool names its accounts under `account_pool_unavailable`, still `unknown` with no reset,
		// so a goal never parks on it; a refusal naming no account still carries no code.
		const billed = await failedTurn(billing);
		expect(billed).toMatchObject({ category: "unknown", code: "account_pool_unavailable" });
		expect(billed?.resetsAt).toBeUndefined();
		const unnamed = await failedTurn(unknown);
		expect(unnamed?.code).toBeUndefined();
		expect(unnamed?.category ?? "unknown").toBe("unknown");
	});

	it("parks a pool of one rate-limited and one billing account only until the limited one resets (senpi#3975)", async () => {
		const now = SOONEST - 60 * 60_000;
		const limitedUntil = SOONEST;
		const billingProbe = now + 60_000;
		const accounts = [
			account("limited", 0, limitedUntil, "rate_limit"),
			account("billed", 1, billingProbe, "billing"),
		];
		const refusal = refusalOf(accounts, now);
		overrideSdkBoundary({ query: failingQuery(refusal) });
		const message = await streamAnthropicSubscription(model, { messages: [] }, { cwd: process.cwd() }).result();

		expect(providerFailureOf([message])).toMatchObject({
			category: "rate_limit",
			code: "account_pool_blocked",
			resetsAt: limitedUntil,
		});
		expect(message.errorMessage).toContain(`billed: billing until ${new Date(billingProbe).toISOString()}`);
		const afterReset = refusalOf(
			[account("limited", 0, limitedUntil, "rate_limit"), account("billed", 1, limitedUntil + 60_000, "billing")],
			limitedUntil + 1,
		);
		expect(afterReset).toMatchObject({ name: "limited" });
	});

	it("reports a pool where every account needs a new login as auth", async () => {
		const failure = await failedTurn(new AllAccountsBlockedError(SOONEST, "auth_error"));

		expect(failure).toMatchObject({ category: "auth", code: "account_pool_auth_blocked" });
	});

	it("does not report a pin to an account that is no longer configured as a rate limit", async () => {
		const failure = await failedTurn(
			new AllAccountsBlockedError(undefined, undefined, undefined, { name: "removed", configured: false }),
		);

		expect(failure?.code).toBeUndefined();
		expect(failure?.category ?? "unknown").toBe("unknown");
	});

	it.each([
		["authentication_failed", "auth"],
		["rate_limit", "rate_limit"],
		["overloaded", "provider_unavailable"],
	] as const)("maps a classified SDK failure (%s) to %s", async (sdkError, category) => {
		const error = new ClassifiedSdkError(classifySdkError(sdkError), new Error(sdkError), false);

		expect((await failedTurn(error))?.category).toBe(category);
	});
});
