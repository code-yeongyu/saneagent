import { describe, expect, it } from "vitest";
import { sanitizeProviderDiagnostic } from "../src/provider-diagnostic.ts";
import { accountPoolNextStep } from "../src/provider-diagnostic-account-pool.ts";

// senpi#8286: a pool refusal's per-account detail and next step survive the boundary revalidation, bounded.

const UNTIL = Date.parse("2026-12-08T13:00:00.000Z");
const pool = {
	accounts: [
		{ name: "work", reason: "rate_limit", blockedUntil: UNTIL },
		{ name: "home", reason: "auth_error" },
	],
	nextStep: { kind: "wait", resetsAt: UNTIL },
};
const base = { category: "rate_limit", code: "account_pool_blocked", evidence: "structured_code", resetsAt: UNTIL };

describe("sanitizeProviderDiagnostic with an account pool", () => {
	it("keeps a valid pool detail on a pool code and drops extra keys inside it", () => {
		const output = sanitizeProviderDiagnostic({
			...base,
			accountPool: { ...pool, accounts: [{ ...pool.accounts[0], token: "x" }, pool.accounts[1]] },
		});
		expect(output).toEqual({ ...base, accountPool: pool });
	});

	it("drops the whole diagnostic when a non-pool code carries a pool or the pool is invalid", () => {
		const invalid = [
			{ ...base, code: "rate_limit_error", accountPool: pool },
			{ ...base, accountPool: { ...pool, nextStep: { kind: "unblock", account: "stranger" } } },
			{ ...base, accountPool: { ...pool, accounts: [{ name: "a\u001b[31m", reason: "rate_limit" }] } },
			{ ...base, accountPool: { ...pool, accounts: [{ name: "a", reason: "Rate Limit!" }] } },
			{ ...base, accountPool: { ...pool, accounts: [] } },
			{
				...base,
				accountPool: {
					accounts: Array.from({ length: 17 }, (_, index) => ({ name: `a${index}`, reason: "rate_limit" })),
					nextStep: { kind: "relogin", accounts: ["a0"] },
				},
			},
		];
		for (const value of invalid) expect(sanitizeProviderDiagnostic(value)).toBeUndefined();
	});
});

describe("accountPoolNextStep precedence", () => {
	const timed = { name: "t", reason: "rate_limit", blockedUntil: UNTIL };
	const login = { name: "l", reason: "auth_error" };
	const billing = { name: "b", reason: "billing" };

	it("waits when an account comes back on its own, re-logs in when all are logins, else names one to unblock", () => {
		expect(accountPoolNextStep([timed, login], UNTIL)).toEqual({ kind: "wait", resetsAt: UNTIL });
		expect(accountPoolNextStep([login, { ...login, name: "m" }], undefined)).toEqual({
			kind: "relogin",
			accounts: ["l", "m"],
		});
		expect(accountPoolNextStep([login, billing], undefined)).toEqual({ kind: "unblock", account: "b" });
		expect(accountPoolNextStep([], UNTIL)).toBeUndefined();
	});
});
