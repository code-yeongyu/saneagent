import type { LinkedSignInOwner } from "../../../linked-sign-in.ts";
import { activeBoundary } from "./auth-lane-boundary.ts";
import { accountDirFor, type ClaudeCliLoginRead, isAccountDir, readClaudeCliLogin } from "./claude-cli-account-dir.ts";
import { buildClaudeCliEnvironment } from "./claude-cli-environment.ts";
import { OwnerLoginRefreshTimeout, refreshOwnerLogin } from "./claude-cli-owner-refresh.ts";
import { ClaudeCliTokenSourceLeak, verifyClaudeCliInitialization } from "./claude-cli-token-source.ts";
import type { Options, SdkQuery } from "./sdk-boundary.ts";

const LINKED_SIGN_IN_REQUIRED_ERROR =
	"authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired. " +
	"Open OmO here and send it one message to renew it, or sign in again.";

/** Why the owner's Claude login could not be used, each told truly. */
const LINKED_LOGIN_ERRORS = {
	missing:
		"authentication_failed: claude_linked_sign_in_missing: There's no Claude sign-in on this computer for Dori " +
		"to use. Sign in to Claude, here or in OmO.",
	unreadable:
		"authentication_failed: claude_linked_sign_in_unreadable: Dori couldn't read your Claude sign-in on this " +
		"computer. Sign in to Claude for this Dori to keep going.",
} as const;

function refreshTimeoutMessage(store: OwnerLogin["store"], timeoutMs: number): string {
	const seconds = Math.ceil(timeoutMs / 1000);
	return store === "keychain"
		? "authentication_failed: claude_linked_sign_in_unreadable: Your Claude sign-in on this computer has expired, " +
				`and Claude didn't finish renewing it within ${seconds} seconds: macOS is likely waiting for you to allow ` +
				"Keychain access. Allow it and try again, or sign in to Claude for this Dori."
		: "authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired, " +
				`and Claude didn't finish renewing it within ${seconds} seconds. Open OmO here and send it one message to ` +
				"renew it, or sign in again.";
}

/**
 * The owner's login, the store it came from (the file store on Linux and Windows, the macOS Keychain, senpi#7837),
 * and the config dir spelling it was found under: the claude CLI names the Keychain item from the config dir path as
 * spelled, never resolved, so a refresh must run under that same spelling to renew the item the owner's CLI reads.
 */
type OwnerLogin = ClaudeCliLoginRead & { readonly store: "file" | "keychain"; readonly configDir: string };

/** The owner's account dir: each spelling to look the Keychain item up under, the owner's own first; its real path. */
type OwnerAccountDir = { readonly spellings: readonly string[]; readonly resolved: string };

function ownerAccountDir(owner: LinkedSignInOwner, dirId: string): OwnerAccountDir {
	const spelled = accountDirFor(owner.spelled, dirId);
	const resolved = accountDirFor(owner.resolved, dirId);
	return { spellings: spelled === resolved ? [spelled] : [spelled, resolved], resolved };
}

/**
 * The file store first: anything stored there but unusable (a link, a malformed value) refuses as it is, so the
 * Keychain never stands in for a credential file this engine rejected. Only a missing file consults the Keychain,
 * under the owner's spelling and then the resolved one (senpi#7968); off macOS there is none.
 */
async function readOwnerLogin(dir: OwnerAccountDir): Promise<OwnerLogin> {
	const now = activeBoundary.now();
	const [spelled = dir.resolved] = dir.spellings;
	const file = await readClaudeCliLogin(dir.resolved, now);
	if (file.kind !== "missing") return { ...file, store: "file", configDir: spelled };
	let store: OwnerLogin["store"] = "file";
	for (const configDir of dir.spellings) {
		const keychain = await activeBoundary.readClaudeCliKeychain(configDir, now);
		if (keychain === undefined) break;
		if (keychain.kind !== "missing") return { ...keychain, store: "keychain", configDir };
		store = "keychain";
	}
	return { kind: "missing", store, configDir: spelled };
}

function linkedLoginError(login: Exclude<OwnerLogin, { kind: "token" }>, cause: unknown): Error {
	const options = cause === undefined ? undefined : { cause };
	if (cause instanceof OwnerLoginRefreshTimeout)
		return new Error(refreshTimeoutMessage(login.store, cause.timeoutMs), options);
	if (login.kind === "unreadable") return new Error(LINKED_LOGIN_ERRORS.unreadable, options);
	if (login.kind === "missing" && login.store === "keychain") return new Error(LINKED_LOGIN_ERRORS.missing, options);
	return new Error(LINKED_SIGN_IN_REQUIRED_ERROR, options);
}

/** Any reply will do: the claude CLI renews a stale login before it sends the request. */
const OWNER_REFRESH_PROMPT = "Reply with OK.";

export type LinkedOwnerRun = {
	readonly query: SdkQuery;
	readonly options: Options;
	readonly environment: NodeJS.ProcessEnv;
	readonly cwd: string;
	readonly signal: AbortSignal | undefined;
};

/**
 * Has the claude CLI renew the owner's login inside the owner's own store (senpi#8193): one turn on the owner's
 * account dir with no token injected, no tools, none of the owner's settings, hooks or MCP servers, and no session
 * written (`persistSession: false` is `--no-session-persistence`), so nothing lands in the owner's transcripts or
 * settings. The CLI must report the owner's own login, exactly like an unlinked account's turn (senpi#4436).
 */
async function runOwnerRefresh(configDir: string, run: LinkedOwnerRun, signal: AbortSignal): Promise<void> {
	const abortController = new AbortController();
	const abort = (): void => abortController.abort(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	const query = run.query({
		prompt: OWNER_REFRESH_PROMPT,
		options: {
			...(run.options.pathToClaudeCodeExecutable === undefined
				? {}
				: { pathToClaudeCodeExecutable: run.options.pathToClaudeCodeExecutable }),
			...(run.options.model === undefined ? {} : { model: run.options.model }),
			abortController,
			cwd: run.cwd,
			env: buildClaudeCliEnvironment(run.environment, { configDir }),
			maxTurns: 1,
			persistSession: false,
			settingSources: [],
			strictMcpConfig: true,
			systemPrompt: "",
			tools: [],
		},
	});
	try {
		if (query.initializationResult) verifyClaudeCliInitialization(await query.initializationResult());
		for await (const _ of query) {
			// the reply is not used
		}
	} finally {
		signal.removeEventListener("abort", abort);
		query.close();
	}
}

/**
 * The owner's live access token for a linked `claude-cli` slot. A stale login is renewed once by the claude CLI in
 * the owner's own store (a real dir, never a link), so the rotated pair lands where the owner's CLI reads it and
 * nothing is forked; any login still unusable afterwards refuses with the reason that is true of it.
 */
export async function linkedOwnerAccessToken(owner: LinkedSignInOwner, dirId: string, run: LinkedOwnerRun) {
	const dir = ownerAccountDir(owner, dirId);
	let login = await readOwnerLogin(dir);
	let refreshFailure: unknown;
	if (login.kind === "stale" && (await isAccountDir(dir.resolved))) {
		const staleLogin = login;
		try {
			login = await refreshOwnerLogin({
				ownerAccountDir: dir.resolved,
				read: () => readOwnerLogin(dir),
				refresh: (signal) =>
					runOwnerRefresh(staleLogin.configDir, run, signal).catch((error: unknown) => {
						if (error instanceof ClaudeCliTokenSourceLeak || signal.aborted) throw error;
						// The login read after the refresh decides; a failed refresh only explains a login still stale.
						refreshFailure = error;
					}),
				timeoutMs: activeBoundary.ownerRefreshTimeoutMs,
				signal: run.signal,
				wait: activeBoundary.sleep,
			});
		} catch (error) {
			if (!(error instanceof OwnerLoginRefreshTimeout)) throw error;
			throw linkedLoginError(staleLogin, error);
		}
	}
	if (login.kind !== "token") throw linkedLoginError(login, refreshFailure);
	return login.accessToken;
}
