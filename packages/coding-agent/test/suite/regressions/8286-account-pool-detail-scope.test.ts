/**
 * senpi#8286 review: the pool detail tells the truth about each account and its scope. A billing or organization
 * block's re-probe time is not when the account is back; a pool larger than the detail bound keeps its flat
 * diagnostic; and a refusal with account fallback off speaks for its one account, not for every account.
 */
import { describe, expect, it } from "vitest";
import { selectAccount } from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { anthropicSubscriptionDiagnostic } from "../../../src/core/extensions/builtin/anthropic-subscription/provider-diagnostic.ts";
import { selectAccount as selectCursorAccount } from "../../../src/core/extensions/builtin/cursor-cli-oauth/affinity.ts";
import { cursorCliDiagnostic } from "../../../src/core/extensions/builtin/cursor-cli-oauth/provider-diagnostic.ts";
import { accountPoolNoticeText } from "../../../src/modes/interactive/components/account-pool-notice.ts";
import {
	account,
	anthropicRefusal,
	BILLING_PROBE,
	LIMITED_UNTIL,
	model,
	NOW,
	refusal,
} from "./8286-account-pool-support.ts";

const POOL_OVER_BOUND = 17;

describe("an all-blocked pool's detail stays true to each account and its scope (senpi#8286)", () => {
	it("keeps billing and organization re-probe times out of the accounts' availability", () => {
		const manual = anthropicSubscriptionDiagnostic(
			anthropicRefusal([
				account("work", 0, "billing", BILLING_PROBE),
				account("team", 1, "org_not_allowed", BILLING_PROBE),
			]),
		);
		expect(manual?.accountPool?.accounts).toEqual([
			{ name: "work", reason: "billing" },
			{ name: "team", reason: "org_not_allowed" },
		]);
		const mixed = anthropicSubscriptionDiagnostic(
			anthropicRefusal([
				account("work", 0, "rate_limit", LIMITED_UNTIL),
				account("home", 1, "billing", BILLING_PROBE),
			]),
		);
		expect(mixed).toMatchObject({ code: "account_pool_blocked", resetsAt: LIMITED_UNTIL });
		expect(mixed?.accountPool).toEqual({
			accounts: [
				{ name: "work", reason: "rate_limit", blockedUntil: LIMITED_UNTIL },
				{ name: "home", reason: "billing" },
			],
			nextStep: { kind: "wait", resetsAt: LIMITED_UNTIL },
		});
		expect(accountPoolNoticeText(manual)).not.toContain(new Date(BILLING_PROBE).toISOString());
	});

	it("keeps the flat diagnostic of a pool larger than the detail bound", () => {
		const accounts = Array.from({ length: POOL_OVER_BOUND }, (_, index) =>
			account(`acct-${index}`, index, "rate_limit", LIMITED_UNTIL),
		);
		expect(anthropicSubscriptionDiagnostic(anthropicRefusal(accounts))).toEqual({
			category: "rate_limit",
			code: "account_pool_blocked",
			evidence: "structured_code",
			resetsAt: LIMITED_UNTIL,
		});
		const cursorAccounts = Array.from({ length: POOL_OVER_BOUND }, (_, index) => ({
			name: `acct-${index}`,
			blockReason: "rate_limit",
			blockedUntil: LIMITED_UNTIL,
		}));
		expect(cursorCliDiagnostic(refusal(() => selectCursorAccount(cursorAccounts, { now: NOW })))).toEqual({
			category: "rate_limit",
			code: "account_pool_blocked",
			evidence: "structured_code",
			resetsAt: LIMITED_UNTIL,
		});
	});

	it("leaves a blocked pin beside a healthy account to its single-account guidance when fallback is off", () => {
		const healthy = { name: "home", source: "login", store: "claude-cli", dirId: "1".padStart(32, "0") } as const;
		const diagnostic = anthropicSubscriptionDiagnostic(
			refusal(() =>
				selectAccount([account("work", 0, "rate_limit", LIMITED_UNTIL), healthy], {
					now: NOW,
					model: model.id,
					accountFallback: false,
					pinnedAccount: "work",
				}),
			),
		);
		expect(diagnostic).toEqual({
			category: "rate_limit",
			code: "account_pool_blocked",
			evidence: "structured_code",
			resetsAt: LIMITED_UNTIL,
		});
		expect(accountPoolNoticeText(diagnostic)).toBeUndefined();
	});
});
