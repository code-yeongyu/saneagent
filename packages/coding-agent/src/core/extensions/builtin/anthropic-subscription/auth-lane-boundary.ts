import type { CredentialStore } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../../../config.ts";
import { AuthStorage } from "../../../auth-storage.ts";
import { type ClaudeCliAuthStatus, readClaudeCliAuthStatus } from "./claude-cli-auth-status.ts";
import { readClaudeCliKeychainToken } from "./claude-cli-keychain.ts";
import { defaultExecutableDeps, resolveClaudeCodeExecutable } from "./executable.ts";

type AuthLaneBoundary = {
	createStore: () => CredentialStore;
	env: () => NodeJS.ProcessEnv;
	getAgentDir: () => string;
	now: () => number;
	platform: () => NodeJS.Platform;
	readClaudeCliKeychainToken: typeof readClaudeCliKeychainToken;
	/** `claude auth status` for one CLI-store account dir: the auth-block re-probe of a `claude-cli` slot. */
	claudeCliAuthStatus: (configDir: string, env: NodeJS.ProcessEnv) => Promise<ClaudeCliAuthStatus>;
	/** The wait before a transient retry on the same account; `undefined` is the failover's own abortable timer. */
	sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
};

const defaultBoundary: AuthLaneBoundary = {
	createStore: () => AuthStorage.create(),
	env: () => process.env,
	getAgentDir,
	now: () => Date.now(),
	platform: () => process.platform,
	readClaudeCliKeychainToken,
	claudeCliAuthStatus: (configDir, env) =>
		readClaudeCliAuthStatus({
			executable: resolveClaudeCodeExecutable({ ...defaultExecutableDeps(), env: (key) => env[key] }),
			configDir,
			parentEnv: env,
		}),
	sleep: undefined,
};
export let activeBoundary = defaultBoundary;

export function overrideAuthLaneBoundary(override: Partial<AuthLaneBoundary>): void {
	activeBoundary = { ...activeBoundary, ...override };
}

export function resetAuthLaneBoundary(): void {
	activeBoundary = defaultBoundary;
}
