import { isProviderDiagnosticResetsAt } from "./utils/provider-diagnostic-vocabulary.ts";

/** One account of a pool that refused a request locally: its name, why it is out, and until when (absent: until someone acts). */
export interface AccountPoolBlockedAccount {
	name: string;
	reason: string;
	blockedUntil?: number;
}

/**
 * What the user can do about a refused pool (senpi#8286), in this precedence: wait until the soonest account that
 * comes back on its own is available again; sign in again when every block is a failed login; otherwise unblock or
 * reset the named account, which nothing brings back by itself.
 */
export type AccountPoolNextStep =
	| { kind: "wait"; resetsAt: number }
	| { kind: "relogin"; accounts: string[] }
	| { kind: "unblock"; account: string };

/** The per-account detail a pool refusal's diagnostic carries beside its pool-level category and code. */
export interface AccountPoolDiagnostic {
	accounts: AccountPoolBlockedAccount[];
	nextStep: AccountPoolNextStep;
}

/** Whether `code` is one a pool refusal is minted with; only those may carry `accountPool`. */
export function isAccountPoolCode(code: string): boolean {
	return (
		code === "account_pool_blocked" || code === "account_pool_auth_blocked" || code === "account_pool_unavailable"
	);
}

const MAX_ACCOUNTS = 16;
const MAX_NAME_CHARACTERS = 64;
const REASON = /^[a-z][a-z_]{0,31}$/;
const AUTH_REASON = "auth_error";

function isControlCharacter(character: string): boolean {
	const code = character.charCodeAt(0);
	return code < 0x20 || code === 0x7f;
}

/** Account names are local labels; a control character in one never reaches a terminal or a log. */
function isAccountName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_NAME_CHARACTERS &&
		![...value].some(isControlCharacter)
	);
}

/**
 * The next step for `accounts`; `resetsAt` is the soonest time an account comes back on its own, when one does. A
 * refusal that names no account has no next step, so it carries no pool detail.
 */
export function accountPoolNextStep(
	accounts: readonly AccountPoolBlockedAccount[],
	resetsAt: number | undefined,
): AccountPoolNextStep | undefined {
	const [first] = accounts;
	if (first === undefined) return undefined;
	if (resetsAt !== undefined) return { kind: "wait", resetsAt };
	if (accounts.every((account) => account.reason === AUTH_REASON))
		return { kind: "relogin", accounts: accounts.map((account) => account.name) };
	const manual =
		accounts.find((account) => account.reason !== AUTH_REASON && account.blockedUntil === undefined) ??
		accounts.find((account) => account.reason !== AUTH_REASON) ??
		first;
	return { kind: "unblock", account: manual.name };
}

/**
 * The pool detail a refusal carries: none when it names no account, or when the pool is larger than the bound
 * `parseAccountPoolDiagnostic` keeps, so an oversized pool still carries its flat category, code and reset.
 */
export function accountPoolDetail(
	accounts: readonly AccountPoolBlockedAccount[],
	resetsAt: number | undefined,
): { accountPool?: AccountPoolDiagnostic } {
	if (accounts.length > MAX_ACCOUNTS) return {};
	const nextStep = accountPoolNextStep(accounts, resetsAt);
	return nextStep === undefined ? {} : { accountPool: { accounts: [...accounts], nextStep } };
}

function parseAccount(value: unknown): AccountPoolBlockedAccount | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const name = Reflect.get(value, "name");
	const reason = Reflect.get(value, "reason");
	const blockedUntil = Reflect.get(value, "blockedUntil");
	if (!isAccountName(name) || typeof reason !== "string" || !REASON.test(reason)) return undefined;
	if (blockedUntil !== undefined && !isProviderDiagnosticResetsAt(blockedUntil)) return undefined;
	return blockedUntil === undefined ? { name, reason } : { name, reason, blockedUntil };
}

function parseNextStep(value: unknown, names: ReadonlySet<string>): AccountPoolNextStep | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	switch (Reflect.get(value, "kind")) {
		case "wait": {
			const resetsAt = Reflect.get(value, "resetsAt");
			return isProviderDiagnosticResetsAt(resetsAt) ? { kind: "wait", resetsAt } : undefined;
		}
		case "relogin": {
			const accounts: unknown = Reflect.get(value, "accounts");
			if (!Array.isArray(accounts) || accounts.length === 0) return undefined;
			const listed = accounts.filter((name): name is string => typeof name === "string" && names.has(name));
			return listed.length === accounts.length ? { kind: "relogin", accounts: listed } : undefined;
		}
		case "unblock": {
			const account = Reflect.get(value, "account");
			return typeof account === "string" && names.has(account) ? { kind: "unblock", account } : undefined;
		}
		default:
			return undefined;
	}
}

/** A fresh, bounded copy of a pool detail that crossed a boundary, or undefined when any part of it is invalid. */
export function parseAccountPoolDiagnostic(value: unknown): AccountPoolDiagnostic | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const rawAccounts: unknown = Reflect.get(value, "accounts");
	if (!Array.isArray(rawAccounts) || rawAccounts.length === 0 || rawAccounts.length > MAX_ACCOUNTS) return undefined;
	const accounts: AccountPoolBlockedAccount[] = [];
	for (const raw of rawAccounts) {
		const account = parseAccount(raw);
		if (account === undefined) return undefined;
		accounts.push(account);
	}
	const nextStep = parseNextStep(Reflect.get(value, "nextStep"), new Set(accounts.map((account) => account.name)));
	return nextStep === undefined ? undefined : { accounts, nextStep };
}
