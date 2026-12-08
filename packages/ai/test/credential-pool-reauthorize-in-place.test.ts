import { describe, expect, it } from "vitest";
import {
	appendLoginSlot,
	type CredentialSlot,
	listSlots,
	type PooledCredential,
	removeSlot,
} from "../src/auth/pool/slots.ts";
import type { OAuthCredential } from "../src/auth/types.ts";

// senpi#3841: re-authenticating a named account refreshes THAT account in place, for every pooled OAuth credential
// shape, instead of saving another `login-N`; and a blocked account can always be removed.

const EXPIRES = 4_000_000_000_000;
const fresh: OAuthCredential = {
	type: "oauth",
	access: "fresh-access",
	refresh: "fresh-refresh",
	expires: EXPIRES + 1,
};
const blocked = { blockReason: "auth_error", blockedUntil: EXPIRES } as const;

function slot(name: string, extra: Record<string, unknown> = {}): CredentialSlot {
	return {
		name,
		source: "login",
		access: `${name}-access`,
		refresh: `${name}-refresh`,
		expires: EXPIRES,
		...extra,
	} as CredentialSlot;
}

function pooled(accounts: CredentialSlot[]): PooledCredential {
	const first = accounts[0] as CredentialSlot;
	return { type: "oauth", access: first.access ?? "", refresh: first.refresh ?? "", expires: EXPIRES, accounts };
}

type Row = { shape: string; stored: PooledCredential; target: string };

const rows: Row[] = [
	{
		shape: "one flat account (ChatGPT, Copilot)",
		stored: { type: "oauth", access: "default-access", refresh: "default-refresh", expires: EXPIRES },
		target: "default",
	},
	{
		shape: "the first of several accounts, mirrored on the flat fields",
		stored: pooled([slot("office", { displayName: "Office", ...blocked }), slot("home")]),
		target: "office",
	},
	{
		shape: "a later account of several",
		stored: pooled([slot("home"), slot("office", { displayName: "Office", ...blocked })]),
		target: "office",
	},
	{
		shape: "a signed-out account kept for reauthorization",
		stored: pooled([slot("home"), slot("office", { displayName: "Office", signedOut: true })]),
		target: "office",
	},
];

describe("a login for a saved account refreshes that account in place (senpi#3841)", () => {
	it.each(rows)("$shape", ({ stored, target }) => {
		const before = listSlots(stored).map((s) => s.name);
		const next = appendLoginSlot(stored, fresh, undefined, { reauthorizeSlot: target }) as PooledCredential;
		const after = listSlots(next);

		expect(after.map((s) => s.name)).toEqual(before);
		expect(after.some((s) => s.name.startsWith("login-"))).toBe(false);
		const refreshed = after.find((s) => s.name === target) as CredentialSlot & Record<string, unknown>;
		expect(refreshed).toMatchObject({ access: fresh.access, refresh: fresh.refresh, expires: fresh.expires });
		expect(refreshed.blockReason).toBeUndefined();
		expect(refreshed.blockedUntil).toBeUndefined();
		expect(refreshed.signedOut).toBeUndefined();
		const original = listSlots(stored).find((s) => s.name === target);
		if (original?.displayName !== undefined) expect(refreshed.displayName).toBe(original.displayName);
		for (const sibling of listSlots(stored).filter((s) => s.name !== target)) {
			expect(after.find((s) => s.name === sibling.name)).toEqual(sibling);
		}
	});
});

describe("a blocked account can be removed (senpi#3841)", () => {
	it("removes the blocked account and keeps the others, re-projecting the flat fields when it was first", () => {
		const stored = pooled([slot("office", blocked), slot("home")]);
		const next = removeSlot(stored, "office") as PooledCredential;
		expect(listSlots(next).map((s) => s.name)).toEqual(["home"]);
		expect(next).toMatchObject({ access: "home-access" });
	});

	it("removing the only, blocked account leaves no credential", () => {
		expect(removeSlot(pooled([slot("office", blocked)]), "office")).toBeUndefined();
	});
});
