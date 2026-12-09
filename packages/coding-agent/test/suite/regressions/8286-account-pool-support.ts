import type { Api, Model } from "@earendil-works/pi-ai";
import type { AccountSlot } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { selectAccount } from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";

// senpi#8286 fixtures: an Anthropic Subscription pool at a fixed clock, and the error a selection refuses with.
export const NOW = Date.parse("2026-12-08T10:00:00.000Z");
export const LIMITED_UNTIL = Date.parse("2026-12-08T13:00:00.000Z");
export const BILLING_PROBE = Date.parse("2026-12-08T10:05:00.000Z");
/** A failed login is stored with a far deadline; it still lasts until a new login. */
export const LOGIN_HOLD = Date.parse("2026-12-10T10:00:00.000Z");

export const model: Model<Api> = {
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

export function account(name: string, index: number, blockReason: string, blockedUntil = LOGIN_HOLD): AccountSlot {
	return {
		name,
		source: "login",
		store: "claude-cli",
		dirId: index.toString(16).padStart(32, "0"),
		blockReason,
		blockedUntil,
	};
}

export function refusal(select: () => unknown): unknown {
	try {
		select();
	} catch (error) {
		return error;
	}
	throw new Error("expected the pool to refuse");
}

export const anthropicRefusal = (accounts: AccountSlot[]) =>
	refusal(() => selectAccount(accounts, { now: NOW, model: model.id }));
