// senpi#5107: re-login, sign-out takeover and receipt origin for Sign in with ChatGPT (SIWC) accounts.
import { describe, expect, test } from "vitest";
import { appendLoginSlot, listSlots, type PooledCredential } from "../src/auth/pool/slots.ts";
import type { AccountLoginReceipt, OAuthCredential } from "../src/auth/types.ts";
import { chatgptSubscriptionProvider } from "../src/providers/chatgpt-subscription.ts";

const identity = chatgptSubscriptionProvider().auth.oauth?.accountIdentity;
const options = { accountIdentity: identity };
const tuple = { route: "siwc" as const, issuer: "https://auth.openai.com", subject: "sub-a", clientId: "client-1" };
const cleared = { access: "", refresh: "", expires: 0, signedOut: true as const };

function siwc(tag: string, expires: number, extra: Partial<OAuthCredential> = {}): OAuthCredential {
	return { type: "oauth", access: `access-${tag}`, refresh: `refresh-${tag}`, expires, ...tuple, ...extra };
}

function append(stored: PooledCredential | undefined, fresh: OAuthCredential) {
	const receipts: [string, AccountLoginReceipt["origin"]][] = [];
	const next = appendLoginSlot(stored, fresh, (name, origin) => receipts.push([name, origin]), options);
	return { next: next as PooledCredential, receipts };
}

describe("an SIWC re-login of a flat stored credential (no accounts array)", () => {
	test("the same issuer/subject/client tuple rewrites it in place and reports a replacement", () => {
		const { next, receipts } = append(siwc("old", 1), siwc("new", 2));
		expect(next.accounts).toBeUndefined();
		expect(next).toMatchObject({ refresh: "refresh-new", expires: 2, ...tuple });
		expect(receipts).toEqual([["default", "replaced"]]);
	});

	test.each([
		["a legacy login next to a flat SIWC credential", siwc("old", 1), { ...siwc("new", 2), route: undefined }],
		["an SIWC login next to a flat legacy credential", { ...siwc("old", 1), route: undefined }, siwc("new", 2)],
	])("%s appends a new account (routes never cross)", (_name, stored, fresh) => {
		const { next, receipts } = append(stored, fresh);
		expect(listSlots(next).map((slot) => [slot.name, slot.refresh, slot.route])).toEqual([
			["default", "refresh-old", stored.route],
			["login-2", "refresh-new", fresh.route],
		]);
		expect(receipts).toEqual([["login-2", "generated"]]);
	});
});

describe("an SIWC re-login never rewrites an environment account", () => {
	test.each([
		["the same SIWC tuple", siwc("new", 2)],
		["a legacy login of the same person", { ...siwc("new", 2), route: undefined }],
	])("%s appends next to an env-sourced slot", (_name, fresh) => {
		const env = { ...siwc("env", 1), name: "default", source: "env" as const };
		const stored: PooledCredential = { ...siwc("env", 1), accounts: [env] };
		const { next } = append(stored, fresh);
		expect(listSlots(next)[0]).toEqual(env);
		expect(listSlots(next).map((slot) => slot.name)).toEqual(["default", "login-2"]);
	});
});

describe("an SIWC tuple match carries the login's account fields onto the kept slot", () => {
	test("the kept slot takes the fresh material and fields, keeps its name and label, and drops its block", () => {
		const saved = {
			...siwc("old", 1, {
				email: "old@example.test",
				idToken: "old-id",
				scopes: ["openid"],
				planUsageEnabled: false,
			}),
			name: "work",
			displayName: "Work",
			source: "login" as const,
			blockReason: "auth_error",
			blockedUntil: 99,
		};
		const sibling = { ...siwc("b", 1, { subject: "sub-b" }), name: "login-2", source: "login" as const };
		const stored: PooledCredential = { ...siwc("old", 1), accounts: [saved, sibling] };
		const fresh = siwc("new", 2, {
			email: "new@example.test",
			idToken: "new-id",
			scopes: ["openid", "chatgpt.tokens.use.direct"],
			planUsageEnabled: true,
		});
		const { next, receipts } = append(stored, fresh);
		expect(listSlots(next)).toEqual([
			{
				name: "work",
				displayName: "Work",
				source: "login",
				access: "access-new",
				refresh: "refresh-new",
				expires: 2,
				...tuple,
				email: "new@example.test",
				idToken: "new-id",
				scopes: ["openid", "chatgpt.tokens.use.direct"],
				planUsageEnabled: true,
			},
			sibling,
		]);
		expect(receipts).toEqual([["work", "replaced"]]);
	});
});

describe("signing in after a whole pooled sign-out (senpi#5025 re-review)", () => {
	test("the same SIWC account is restored in place: no dead copy beside it, and its pin stays valid", () => {
		const work = { ...siwc("old", 1), name: "work", displayName: "Work", source: "login" as const, ...cleared };
		const home = { ...siwc("home", 1, { subject: "sub-b" }), name: "home", source: "login" as const, ...cleared };
		const stored: PooledCredential = { ...siwc("old", 1), ...cleared, accounts: [work, home], pinned: "work" };
		const { next, receipts } = append(stored, siwc("new", 2));
		expect(listSlots(next).map((slot) => [slot.name, slot.refresh, slot.signedOut])).toEqual([
			["work", "refresh-new", undefined],
			["home", "", true],
		]);
		expect(next).toMatchObject({ refresh: "refresh-new", pinned: "work" });
		expect(next).not.toHaveProperty("signedOut");
		expect(receipts).toEqual([["work", "replaced"]]);
	});

	test("another account takes over as a new account, and a pin on a signed-out account is dropped", () => {
		const work = { ...siwc("old", 1), name: "work", source: "login" as const, ...cleared };
		const stored: PooledCredential = { ...siwc("old", 1), ...cleared, accounts: [work], pinned: "work" };
		const { next, receipts } = append(stored, siwc("other", 2, { subject: "sub-other" }));
		expect(listSlots(next).map((slot) => [slot.name, slot.refresh])).toEqual([
			["work", ""],
			["login-2", "refresh-other"],
		]);
		expect(next).toMatchObject({ refresh: "refresh-other" });
		expect(next).not.toHaveProperty("pinned");
		expect(next).not.toHaveProperty("signedOut");
		expect(receipts).toEqual([["login-2", "generated"]]);
	});

	test("a login that returns its own accounts projects its signed-in account and clears signedOut", () => {
		const work = { ...siwc("old", 1), name: "work", source: "login" as const, ...cleared };
		const stored: PooledCredential = { ...siwc("old", 1), ...cleared, accounts: [work] };
		const providerPool: PooledCredential = {
			...siwc("new", 2),
			accounts: [{ ...siwc("new", 2), name: "fresh", source: "login" }],
		};
		const next = appendLoginSlot(stored, providerPool, undefined, options) as PooledCredential;
		expect(listSlots(next).map((slot) => slot.name)).toEqual(["work", "fresh"]);
		expect(next).toMatchObject({ access: "access-new", refresh: "refresh-new", expires: 2 });
		expect(next).not.toHaveProperty("signedOut");
	});
});
