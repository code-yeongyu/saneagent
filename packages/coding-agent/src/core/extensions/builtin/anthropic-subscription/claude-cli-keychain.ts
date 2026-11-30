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
/** `security`'s exit status for errSecInteractionNotAllowed: no login session (an ssh shell) or a locked Keychain. */
const INTERACTION_NOT_ALLOWED = 36;

/** The Keychain exists but this process may not read it; distinct from "not signed in". */
export const KEYCHAIN_UNREADABLE = "keychain_unreadable";

function isInteractionRefused(error: unknown): boolean {
	const { code, stderr } = error as { code?: unknown; stderr?: unknown };
	if (code === INTERACTION_NOT_ALLOWED) return true;
	return typeof stderr === "string" && /interaction is not allowed|keychain.*locked/i.test(stderr);
}
const ACCOUNT_NAME = /^[a-zA-Z0-9._-]+$/;

const runSecurity: SecurityRunner = (args, timeoutMs) =>
	new Promise((resolve, reject) => {
		execFile("security", [...args], { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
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
 * refreshed or written (senpi#7837). `KEYCHAIN_UNREADABLE` when macOS refuses this process the Keychain (a locked
 * Keychain, or an engine started outside the user's login session, e.g. from ssh). Undefined off macOS, and when
 * the item is missing, malformed or already expired.
 */
export async function readClaudeCliKeychainToken(
	configDir: string,
	now: number,
	deps: KeychainReaderDeps = defaultDeps,
): Promise<string | typeof KEYCHAIN_UNREADABLE | undefined> {
	if (deps.platform !== "darwin") return undefined;
	const args = [
		"find-generic-password",
		"-a",
		keychainAccount(deps.user()),
		"-s",
		claudeCliKeychainService(configDir),
		"-w",
	];
	let parsed: unknown;
	try {
		parsed = parseItem(await deps.run(args, KEYCHAIN_READ_TIMEOUT_MS));
	} catch (error) {
		return isInteractionRefused(error) ? KEYCHAIN_UNREADABLE : undefined;
	}
	const oauth =
		typeof parsed === "object" && parsed !== null ? (parsed as { claudeAiOauth?: unknown }).claudeAiOauth : undefined;
	if (typeof oauth !== "object" || oauth === null) return undefined;
	const { accessToken, expiresAt } = oauth as { accessToken?: unknown; expiresAt?: unknown };
	if (typeof accessToken !== "string" || accessToken === "") return undefined;
	if (typeof expiresAt === "number" && expiresAt <= now) return undefined;
	return accessToken;
}
