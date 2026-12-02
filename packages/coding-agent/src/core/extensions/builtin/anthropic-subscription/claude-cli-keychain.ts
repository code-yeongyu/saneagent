import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";

/** Runs `security` with the given arguments and resolves its stdout; rejects on a non-zero exit or the timeout. */
export type SecurityRunner = (args: readonly string[], timeoutMs: number) => Promise<string>;

export interface KeychainReaderDeps {
	readonly platform: NodeJS.Platform;
	readonly user: () => string | undefined;
	readonly run: SecurityRunner;
}

const KEYCHAIN_READ_TIMEOUT_MS = 5_000;
/** `security`'s exit status for errSecItemNotFound. */
const ITEM_NOT_FOUND = 44;

/**
 * What reading the owner's item gave. `missing`: no item under that name. `unreadable`: the item exists but this
 * process may not read it (a refusal, a locked Keychain, a prompt nobody answered before the timeout, an unparsable
 * value). `stale`: read, and its access token is past its expiry: only the claude CLI refreshes it.
 */
export type ClaudeCliKeychainRead =
	| { readonly kind: "token"; readonly accessToken: string }
	| { readonly kind: "missing" }
	| { readonly kind: "unreadable" }
	| { readonly kind: "stale" };

function isItemNotFound(error: unknown): boolean {
	const { code, stderr } = error as { code?: unknown; stderr?: unknown };
	return code === ITEM_NOT_FOUND || (typeof stderr === "string" && /could not be found/i.test(stderr));
}
const ACCOUNT_NAME = /^[a-zA-Z0-9._-]+$/;

const runSecurity: SecurityRunner = (args, timeoutMs) =>
	new Promise((resolve, reject) => {
		execFile("/usr/bin/security", [...args], { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
			if (error) reject(Object.assign(error, { stderr }));
			else resolve(stdout);
		});
	});

const defaultDeps: KeychainReaderDeps = {
	platform: process.platform,
	user: () => {
		try {
			return process.env.USER || userInfo().username;
		} catch {
			return undefined;
		}
	},
	run: runSecurity,
};

/** The Keychain service Claude Code uses for a non-default config dir: the first 8 hex of the dir's sha256. */
export function claudeCliKeychainService(configDir: string): string {
	return `Claude Code-credentials-${createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8)}`;
}

/** Claude Code's Keychain account: the user name when it is a plain name, else its fixed fallback. */
function keychainAccount(user: string | undefined): string {
	return user !== undefined && ACCOUNT_NAME.test(user) ? user : "claude-code-user";
}

/** The stored item: the same JSON as the file store, possibly hex-encoded by the writer. */
function parseItem(raw: string): unknown {
	const text = raw.trim();
	try {
		return JSON.parse(text);
	} catch {
		if (!/^(?:[0-9a-fA-F]{2})+$/.test(text)) return undefined;
		try {
			return JSON.parse(Buffer.from(text, "hex").toString("utf8"));
		} catch {
			return undefined;
		}
	}
}

/**
 * The access token the claude CLI keeps for a config dir in the macOS login Keychain, as it stands: read only, never
 * refreshed or written (senpi#7837). The item's existence is checked first without its secret, which never prompts, so
 * a missing login is told apart without touching the Keychain's access control. The secret read is bounded: a prompt
 * nobody answers (a background engine, an item whose access list does not name `security`) ends at the timeout as
 * `unreadable`, never as an expired login. Undefined off macOS.
 */
export async function readClaudeCliKeychainToken(
	configDir: string,
	now: () => number,
	deps: KeychainReaderDeps = defaultDeps,
): Promise<ClaudeCliKeychainRead | undefined> {
	if (deps.platform !== "darwin") return undefined;
	const item = ["-a", keychainAccount(deps.user()), "-s", claudeCliKeychainService(configDir)];
	try {
		await deps.run(["find-generic-password", ...item], KEYCHAIN_READ_TIMEOUT_MS);
	} catch (error) {
		return isItemNotFound(error) ? { kind: "missing" } : { kind: "unreadable" };
	}
	let parsed: unknown;
	try {
		parsed = parseItem(await deps.run(["find-generic-password", ...item, "-w"], KEYCHAIN_READ_TIMEOUT_MS));
	} catch {
		return { kind: "unreadable" };
	}
	const oauth =
		typeof parsed === "object" && parsed !== null ? (parsed as { claudeAiOauth?: unknown }).claudeAiOauth : undefined;
	if (typeof oauth !== "object" || oauth === null) return { kind: "unreadable" };
	const { accessToken, expiresAt } = oauth as { accessToken?: unknown; expiresAt?: unknown };
	if (
		typeof accessToken !== "string" ||
		accessToken === "" ||
		typeof expiresAt !== "number" ||
		!Number.isFinite(expiresAt)
	)
		return { kind: "unreadable" };
	if (expiresAt <= now()) return { kind: "stale" };
	return { kind: "token", accessToken };
}
