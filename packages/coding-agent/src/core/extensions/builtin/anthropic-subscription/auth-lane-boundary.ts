import type { CredentialStore } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../../../config.ts";
import { AuthStorage } from "../../../auth-storage.ts";
import { type ClaudeCliAuthStatus, readClaudeCliAuthStatus } from "./claude-cli-auth-status.ts";
import { type ClaudeCliKeychainRead, readClaudeCliKeychainToken } from "./claude-cli-keychain.ts";
import { OWNER_REFRESH_TIMEOUT_MS } from "./claude-cli-owner-refresh.ts";
import { defaultExecutableDeps, resolveClaudeCodeExecutable } from "./executable.ts";

type AuthLaneBoundary = {
	createStore: () => CredentialStore;
	env: () => NodeJS.ProcessEnv;
	getAgentDir: () => string;
	now: () => number;
	/** `claude auth status` for one CLI-store account dir: the auth-block re-probe of a `claude-cli` slot. */
	claudeCliAuthStatus: (configDir: string, env: NodeJS.ProcessEnv) => Promise<ClaudeCliAuthStatus>;
	/** The macOS Keychain item the claude CLI keeps for a config dir; undefined off macOS. */
	readClaudeCliKeychain: (configDir: string, now: number) => Promise<ClaudeCliKeychainRead | undefined>;
	/** How long the claude CLI may take to renew a linked account's owner login before the turn refuses. */
	ownerRefreshTimeoutMs: number;
	/**
	 * The wait before a transient retry on the same account or another try at a login refresh lock; `undefined` is the
	 * failover's own abortable timer and the lock's plain one.
	 */
	sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
};

const defaultBoundary: AuthLaneBoundary = {
	createStore: () => AuthStorage.create(),
	env: () => process.env,
	getAgentDir,
	now: () => Date.now(),
	claudeCliAuthStatus: (configDir, env) =>
		readClaudeCliAuthStatus({
			executable: resolveClaudeCodeExecutable({ ...defaultExecutableDeps(), env: (key) => env[key] }),
			configDir,
			parentEnv: env,
		}),
	readClaudeCliKeychain: (configDir, now) => readClaudeCliKeychainToken(configDir, now),
	ownerRefreshTimeoutMs: OWNER_REFRESH_TIMEOUT_MS,
	sleep: undefined,
};
export let activeBoundary = defaultBoundary;

export function overrideAuthLaneBoundary(override: Partial<AuthLaneBoundary>): void {
	activeBoundary = { ...activeBoundary, ...override };
}

export function resetAuthLaneBoundary(): void {
	activeBoundary = defaultBoundary;
}
