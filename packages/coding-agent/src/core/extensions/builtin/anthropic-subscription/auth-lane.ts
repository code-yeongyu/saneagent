import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { linkedSignInOwnerDir } from "../../../linked-sign-in.ts";
import { CredentialStoreBusyError } from "../../../lockfile-policy.ts";
import { emitProviderAccountFailover, emitProviderAccountsChanged } from "./account-events.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
import {
	type AccountSlot,
	type AnthropicSubscriptionCredential,
	type ClaudeCliAccountSlot,
	type EnvAccountSlot,
	emptyCredential,
	envSlotToken,
	listAccounts,
	unusableStoredSlotCount,
} from "./accounts.ts";
import { isBlockedFor, type PinSource, selectAccount } from "./affinity.ts";
import { type AuthenticatedAttemptInput, createAttemptMessages, type RetainableAttempt } from "./auth-attempt.ts";
import { recoverAuthBlockedSlots } from "./auth-block-recovery.ts";
import { activeBoundary } from "./auth-lane-boundary.ts";
import { hasRequestOauthToken, mergeRequestAuthEnvironment, stripManagedAuthEnvironment } from "./auth-environment.ts";
import {
	accountDirFor,
	type ClaudeCliLoginRead,
	claudeCliSharedRoot,
	ensureAccountDir,
	isAccountDir,
	readClaudeCliLogin,
} from "./claude-cli-account-dir.ts";
import { readClaudeCliKeychainToken } from "./claude-cli-keychain.ts";
import { buildClaudeCliEnvironment } from "./claude-cli-environment.ts";
import { awaitLoginRefresh, refreshOwnerLogin } from "./claude-cli-owner-refresh.ts";
import { ClaudeCliTokenSourceLeak, profileChanged, verifyClaudeCliInitialization } from "./claude-cli-token-source.ts";
import { writeConfigDirCredential } from "./config-dir-credentials.ts";
import {
	asksLegacyLongContext,
	CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW,
	claudeCodeMaxContextTokens,
} from "./context-window.ts";
import { isExtraUsageExhausted } from "./errors.ts";
import { runFailover } from "./failover.ts";
import { logContinuityEvent } from "./session-observability.ts";
import { markLongContextRefused } from "./long-context.ts";
import { classifyForRequest, retryAtStandardWindowOnce, sdkFailure, visibleSdkMessage } from "./long-context-retry.ts";
import { refreshFailure } from "./refresh-failure.ts";
import type { AnthropicSubscriptionAuthLane } from "./options.ts";
import type { Options, SDKMessage, SdkQuery } from "./sdk-boundary.ts";
import type { AnthropicSubscriptionProviderSettings, AnthropicSubscriptionTokenInjection } from "./settings.ts";
import { ClaudeSignInRequiredError, isServableAccountSlot, signInRequiredAccounts } from "./sign-in-again.ts";

export { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
export { overrideAuthLaneBoundary, resetAuthLaneBoundary } from "./auth-lane-boundary.ts";

const DEFAULT_FALLBACK_OUTPUT_TOKENS = 32_000;
const MIN_FALLBACK_OUTPUT_TOKENS = 8_192;

/** A managed lane with an empty pool must refuse rather than spawn the SDK against ambient host credentials. */
const NO_MANAGED_ACCOUNTS_ERROR =
	"authentication_failed: No Anthropic Subscription accounts configured for the managed lane; " +
	"run /login anthropic-subscription or set CLAUDE_CODE_OAUTH_TOKEN";

/**
 * A stored account that names no account cannot be selected, signed into, or affinity-routed, and its seat digest would
 * hash an undefined name. Refusing here keeps the turn from silently falling back to ambient host credentials
 * (oh-my-openagent#12228).
 */
const LINKED_SIGN_IN_REQUIRED_ERROR =
	"authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired. " +
	"Open OmO here and send it one message to renew it, or sign in again.";

/** A linked Dori on macOS: why the owner's Claude login in the Keychain could not be used, each told truly. */
const LINKED_KEYCHAIN_ERRORS = {
	missing:
		"authentication_failed: claude_linked_sign_in_missing: There's no Claude sign-in on this computer for Dori " +
		"to use. Sign in to Claude, here or in OmO.",
	unreadable:
		"authentication_failed: claude_linked_sign_in_unreadable: Dori couldn't read your Claude sign-in on this " +
		"computer. Sign in to Claude for this Dori to keep going.",
} as const;

const UNUSABLE_STORED_ACCOUNT_ERROR =
	"claude_account_unusable: a stored Claude account has no name, so no turn can use it; " +
	"run /login anthropic-subscription to add a named account";

export type { AuthenticatedAttemptInput } from "./auth-attempt.ts";

export type AuthenticatedQueryInput = {
	prompt: Parameters<SdkQuery>[0]["prompt"];
	query: SdkQuery;
	buildOptions: (lane: AnthropicSubscriptionAuthLane) => Options;
	providerSettings: AnthropicSubscriptionProviderSettings;
	/** Effective request auth environment; overrides the host for account discovery and SDK spawn. */
	env?: Record<string, string>;
	signal?: AbortSignal;
	sessionId?: string;
	/** The requested model id: a usage limit on one model family blocks only that family (senpi#2555). */
	model?: string;
	/** Request-scoped CLI pin; takes precedence over persistent settings and account pins. */
	pinnedAccount?: string;
	/**
	 * A connection test of `pinnedAccount` alone (senpi#4436): no auth-block recovery across the pool, the account
	 * is tried even while blocked, and no block is stored or cleared. Requires `pinnedAccount`.
	 */
	probe?: boolean;
	/** Accounts already attempted on this person's turn; absent on automated and auxiliary requests. */
	recheckedAccounts?: Set<string>;
	/** The account this session's SDK transcript lives under; preferred while it can serve (senpi#2891). */
	preferredAccount?: string;
	onQuery?: (query: ReturnType<SdkQuery>) => void;
	/** Called once when a refused [1m] request is retried at the 200k window, so the turn can say so. */
	onLongContextFallback?: () => void;
	/** Full request context estimate, including a resident session's already billed prefix. */
	contextTokens?: () => number;
	/** Explicit response cap for the 200k retry; otherwise it uses the fallback default. */
	outputReserveTokens?: number;
	onAttemptStart?: () => void;
	createAttempt?: (
		input: AuthenticatedAttemptInput,
	) => RetainableAttempt<SDKMessage> | Promise<RetainableAttempt<SDKMessage>>;
};

type ManagedPool = {
	accounts: AccountSlot[];
	environment: NodeJS.ProcessEnv;
	lane: Exclude<AnthropicSubscriptionTokenInjection, "ambient">;
	pinnedAccount?: string;
	pinSource?: Exclude<PinSource, "cli">;
	accountOrder?: readonly string[];
	store: CredentialStore;
};

export function resolveEffectiveLane(
	settings: AnthropicSubscriptionProviderSettings,
	accounts: readonly AccountSlot[],
): AnthropicSubscriptionTokenInjection {
	return settings.tokenInjection ?? (accounts.length > 0 ? "oauth-slots" : "ambient");
}

async function managedPool(
	settings: AnthropicSubscriptionProviderSettings,
	requestEnvironment?: Record<string, string>,
): Promise<ManagedPool | undefined> {
	const store = activeBoundary.createStore();
	let credential = await store.read(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID);
	const environment = mergeRequestAuthEnvironment(activeBoundary.env(), requestEnvironment);
	let accounts = listAccounts(
		(credential as AnthropicSubscriptionCredential | undefined) ?? emptyCredential(),
		(name) => environment[name],
	);
	if (!credential && accounts.length > 0) {
		credential = await store.modify(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, async () => emptyCredential());
		accounts = listAccounts(
			(credential as AnthropicSubscriptionCredential) ?? emptyCredential(),
			(name) => environment[name],
		);
	}
	const configuredLane = resolveEffectiveLane(settings, accounts);
	const lane =
		configuredLane === "config-dir" && hasRequestOauthToken(requestEnvironment) ? "oauth-slots" : configuredLane;
	const unusableStoredAccounts = unusableStoredSlotCount(credential);
	if (lane === "ambient") {
		// An ambient lane the user configured explicitly is their choice and is never overridden (omo#6784); a lane that
		// defaulted to ambient only because every stored account was dropped names the real cause instead.
		if (settings.tokenInjection === "ambient" || unusableStoredAccounts === 0) return undefined;
		throw new Error(UNUSABLE_STORED_ACCOUNT_ERROR);
	}
	if (accounts.length === 0) throw new Error(NO_MANAGED_ACCOUNTS_ERROR);
	const stored = credential?.type === "oauth" ? (credential as AnthropicSubscriptionCredential) : undefined;
	return {
		accounts,
		environment,
		lane,
		pinnedAccount: settings.pinnedAccount ?? stored?.pinned,
		...(settings.pinnedAccount !== undefined
			? { pinSource: "settings" as const }
			: stored?.pinned !== undefined
				? { pinSource: "stored" as const }
				: {}),
		...(stored?.order === undefined ? {} : { accountOrder: stored.order }),
		store,
	};
}

function storedAccounts(credential: Credential | undefined, pool: ManagedPool): AccountSlot[] {
	const stored = credential?.type === "oauth" ? (credential as AnthropicSubscriptionCredential) : undefined;
	return listAccounts(stored ?? emptyCredential(), (key) => pool.environment[key]);
}

function laneFor(pool: ManagedPool, slot: AccountSlot): AnthropicSubscriptionAuthLane {
	return slot.store === "claude-cli" ? "claude-cli" : pool.lane;
}

type PreparedSlot = {
	env: Record<string, string | undefined>;
	credentialDigest: string;
	/** Checks the account the CLI initialized with; absent when this engine chose the token itself. */
	verifyInitialization?: (initialization: unknown) => Promise<void>;
};

function configDirDigest(configDir: string): string {
	return createHash("sha256").update(`claude-cli\0${configDir}`).digest("hex");
}

/** The owner's login and the store it came from: the file store (Linux, Windows) or the macOS Keychain (senpi#7837). */
type OwnerLogin = ClaudeCliLoginRead & { readonly store: "file" | "keychain" };

async function readOwnerLogin(ownerAccountDir: string): Promise<OwnerLogin> {
	const now = activeBoundary.now();
	const file = await readClaudeCliLogin(ownerAccountDir, now);
	if (file.kind === "token" || file.kind === "stale") return { ...file, store: "file" };
	const keychain = await readClaudeCliKeychainToken(ownerAccountDir, now);
	return keychain === undefined ? { ...file, store: "file" } : { ...keychain, store: "keychain" };
}

function linkedLoginError(login: OwnerLogin, cause: unknown): Error {
	const message =
		login.store === "keychain" && login.kind !== "stale"
			? LINKED_KEYCHAIN_ERRORS[login.kind === "unreadable" ? "unreadable" : "missing"]
			: LINKED_SIGN_IN_REQUIRED_ERROR;
	return new Error(message, cause === undefined ? undefined : { cause });
}

/** Any reply will do: the claude CLI renews a stale login before it sends the request. */
const OWNER_REFRESH_PROMPT = "Reply with OK.";

type OwnerRefreshRun = {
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
async function runOwnerRefresh(ownerAccountDir: string, run: OwnerRefreshRun): Promise<void> {
	const abortController = new AbortController();
	const abort = (): void => abortController.abort();
	run.signal?.addEventListener("abort", abort, { once: true });
	const query = run.query({
		prompt: OWNER_REFRESH_PROMPT,
		options: {
			...(run.options.pathToClaudeCodeExecutable === undefined
				? {}
				: { pathToClaudeCodeExecutable: run.options.pathToClaudeCodeExecutable }),
			...(run.options.model === undefined ? {} : { model: run.options.model }),
			abortController,
			cwd: run.cwd,
			env: buildClaudeCliEnvironment(run.environment, { configDir: ownerAccountDir }),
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
		run.signal?.removeEventListener("abort", abort);
		query.close();
	}
}

/**
 * A claude-cli account turn: no token, only the account's own config dir (its links repaired first, so the
 * transcript lands in the shared root). Every inherited auth variable is stripped, so the CLI can only use
 * the login in its own store.
 */
async function prepareClaudeCliSlot(
	pool: ManagedPool,
	slot: ClaudeCliAccountSlot,
	run: Omit<OwnerRefreshRun, "environment" | "cwd">,
): Promise<PreparedSlot> {
	const agentDir = activeBoundary.getAgentDir();
	const accountDir = ensureAccountDir({
		agentDir,
		dirId: slot.dirId,
		sharedRoot: claudeCliSharedRoot(pool.environment),
	});
	const env = buildClaudeCliEnvironment(pool.environment, { configDir: accountDir });
	const ownerDir = await linkedSignInOwnerDir(join(agentDir, "auth.json"));
	if (ownerDir === undefined) {
		await awaitLoginRefresh(accountDir, run.signal);
		return {
			env,
			credentialDigest: configDirDigest(accountDir),
			verifyInitialization: claudeCliInitializationCheck(pool, slot),
		};
	}
	// A store linked from the owner's agent dir: the login lives in the owner's account dir, which `ownerDir` names by
	// its resolved path (senpi#7968). Nothing of the owner's is written but the login itself.
	const ownerAccountDir = accountDirFor(ownerDir, slot.dirId);
	let login = await readOwnerLogin(ownerAccountDir);
	let refreshFailure: unknown;
	// An expired token: only the claude CLI may exchange the owner's refresh token, inside the owner's own store (a
	// real dir, never a link), so the rotated pair lands where the owner's CLI reads it and nothing is forked.
	if (login.kind === "stale" && (await isAccountDir(ownerAccountDir))) {
		login = await refreshOwnerLogin({
			ownerAccountDir,
			read: () => readOwnerLogin(ownerAccountDir),
			refresh: () =>
				runOwnerRefresh(ownerAccountDir, { ...run, environment: pool.environment, cwd: accountDir }).catch(
					(error: unknown) => {
						if (error instanceof ClaudeCliTokenSourceLeak || run.signal?.aborted) throw error;
						// The login read after the refresh decides; a failed refresh only explains a login still stale.
						refreshFailure = error;
					},
				),
			...(run.signal === undefined ? {} : { signal: run.signal }),
		});
	} else if (login.kind === "stale") {
		login = { kind: "missing", store: login.store };
	}
	if (login.kind !== "token") throw linkedLoginError(login, refreshFailure);
	// A live token is read, never copied: the CLI keeps this agent dir's own config dir.
	return {
		env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: login.accessToken },
		credentialDigest: createHash("sha256").update(login.accessToken).digest("hex"),
	};
}

/**
 * Fails the attempt closed on an inherited credential. Only after the check passed is the profile the CLI reported
 * stored when it changed; that write is bookkeeping, so a busy or failing store is logged and never fails the turn.
 */
function claudeCliInitializationCheck(pool: ManagedPool, slot: ClaudeCliAccountSlot) {
	return async (initialization: unknown): Promise<void> => {
		const reported = verifyClaudeCliInitialization(initialization);
		if (!profileChanged(slot.profile, reported)) return;
		const profile = { ...reported, checkedAt: activeBoundary.now() };
		slot.profile = profile;
		try {
			await pool.store.modify(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, async (current) => {
				if (current?.type !== "oauth") return current;
				const credential = current as AnthropicSubscriptionCredential;
				return {
					...credential,
					accounts: (credential.accounts ?? []).map((candidate) =>
						candidate.name === slot.name && candidate.store === "claude-cli"
							? { ...candidate, profile }
							: candidate,
					),
				};
			});
		} catch (error) {
			logContinuityEvent("claude_cli_profile_write_failed", {
				accountName: slot.name,
				reason: error instanceof CredentialStoreBusyError ? "store_busy" : "store_error",
			});
		}
	};
}

/** An env token account's turn: the token goes to the SDK child, or into a per-account config dir on that lane. */
function prepareEnvSlot(
	pool: ManagedPool,
	slot: EnvAccountSlot,
): { env: Record<string, string | undefined>; credentialDigest: string } {
	const environment = pool.environment;
	const access = envSlotToken((name) => environment[name], slot.name);
	if (!access) throw new Error("authentication_failed: selected OAuth token is unavailable");
	const childEnvironment = stripManagedAuthEnvironment(environment);
	const credentialDigest = createHash("sha256").update(access).digest("hex");
	if (pool.lane === "oauth-slots") {
		return { env: { ...childEnvironment, CLAUDE_CODE_OAUTH_TOKEN: access }, credentialDigest };
	}
	const directory = writeConfigDirCredential(activeBoundary.getAgentDir(), slot, access);
	return { env: { ...childEnvironment, CLAUDE_CONFIG_DIR: directory }, credentialDigest };
}

/** Resolves managed OAuth immediately before each subprocess spawn and retries only pre-delta failures. */
export async function* queryWithAuthLane(input: AuthenticatedQueryInput): AsyncGenerator<SDKMessage> {
	const signal = input.signal ?? new AbortController().signal;
	const pool = await managedPool(input.providerSettings, input.env);
	let standardWindow = false;
	let retryAccountName: string | undefined;
	let outputReserveTokens = input.outputReserveTokens ?? DEFAULT_FALLBACK_OUTPUT_TOKENS;
	const buildOptions = (lane: AnthropicSubscriptionAuthLane): Options => {
		const options = input.buildOptions(lane);
		if (standardWindow) {
			options.model = options.model?.replace(/\[1m\]$/, "");
			options.env = {
				...options.env,
				// Claude Code then refuses only past the 200k window itself; the prompt-plus-output check below keeps the fit.
				CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(
					claudeCodeMaxContextTokens(CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW, outputReserveTokens),
				),
				// Reserve and request the same output budget, not the model catalog's ceiling.
				CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputReserveTokens),
			};
		}
		return options;
	};
	const onLongContextRefused = (error: unknown): void => {
		if (isExtraUsageExhausted(error)) {
			// The full estimate already includes the preamble margin when no billed prefix exists.
			const contextTokens = input.contextTokens?.() ?? 0;
			outputReserveTokens =
				input.outputReserveTokens ??
				Math.max(
					MIN_FALLBACK_OUTPUT_TOKENS,
					Math.min(DEFAULT_FALLBACK_OUTPUT_TOKENS, CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW - contextTokens),
				);
			if (contextTokens > CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW - outputReserveTokens) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new Error(
					`${reason} The prompt plus ${outputReserveTokens} output tokens cannot fit the 200k retry. Top up extra usage to keep the 1M window, or start a new session or compact this session before retrying.`,
				);
			}
			// Exhausted balance is not an entitlement verdict: only this request uses 200k.
			standardWindow = true;
		} else {
			markLongContextRefused();
		}
		input.onLongContextFallback?.();
	};
	if (!pool) {
		const parentEnvironment = mergeRequestAuthEnvironment(activeBoundary.env(), input.env);
		const ambientEnvironment: Record<string, string | undefined> = { ...parentEnvironment };
		for (const name of Object.keys(ambientEnvironment)) {
			if (name.startsWith("SENPI_")) delete ambientEnvironment[name];
		}
		// Lane-owned variables from buildOptions (the compaction-owner overlay) win over the host.
		let askedLegacyLongContext = false;
		const ambientAttempt = async () => {
			const options = buildOptions("ambient");
			askedLegacyLongContext = asksLegacyLongContext(options.model);
			options.env = { ...ambientEnvironment, ...options.env };
			return createAttemptMessages(input, { accountName: "ambient", accounts: [], authLane: "ambient", options });
		};
		yield* retryAtStandardWindowOnce(ambientAttempt, () => askedLegacyLongContext, onLongContextRefused);
		return;
	}
	if (input.probe === true) {
		const probed = pool.accounts.find((account) => account.name === input.pinnedAccount);
		if (probed === undefined)
			throw new Error(`authentication_failed: no stored account named ${input.pinnedAccount}`);
		const { blockedUntil: _until, blockReason: _reason, blockedAt: _at, modelBlocks: _model, ...unblocked } = probed;
		pool.accounts = [unblocked as AccountSlot];
	} else {
		pool.accounts = await recoverAuthBlockedSlots({
			store: pool.store,
			providerId: ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
			accounts: pool.accounts,
			signal,
			reload: async () => storedAccounts(await pool.store.read(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID), pool),
			isUsable: (account) => !isBlockedFor(account, activeBoundary.now(), input.model),
			now: activeBoundary.now(),
			transientError: (error) => (error instanceof CredentialStoreBusyError ? error : refreshFailure(error)),
			claudeCliStatus: async (slot) => {
				const configDir = accountDirFor(activeBoundary.getAgentDir(), slot.dirId);
				return (await activeBoundary.claudeCliAuthStatus(configDir, pool.environment)).state;
			},
		});
	}
	// A slot that must sign in again is never selected, like a removed one, and neither is a stored CLI slot whose
	// account dir id is unusable: that slot carries no readable login and preparing it would fail with an internal
	// error before the first model call (omo#12228). With none left the turn names them.
	const signedOut = signInRequiredAccounts(pool.accounts);
	pool.accounts = pool.accounts.filter(isServableAccountSlot);
	if (pool.accounts.length === 0) throw new ClaudeSignInRequiredError(signedOut);
	let askedLegacyLongContext = false;
	// A linked store is the owner's and never written: its account blocks live for this turn only.
	const ownStore = linkedSignInOwnerDir(join(activeBoundary.getAgentDir(), "auth.json")).then(
		(owner) => owner === undefined,
	);
	yield* runFailover({
		...(activeBoundary.sleep === undefined ? {} : { sleep: activeBoundary.sleep }),
		accounts: pool.accounts,
		recheckedAccounts: input.probe === true ? undefined : input.recheckedAccounts,
		accountFallback: input.providerSettings.accountFallback,
		selectFn: (accounts) =>
			selectAccount(accounts, {
				sessionId: input.sessionId,
				pinnedAccount: input.pinnedAccount ?? pool.pinnedAccount,
				...(input.pinnedAccount !== undefined
					? { pinSource: "cli" as const }
					: pool.pinSource === undefined
						? {}
						: { pinSource: pool.pinSource }),
				accountFallback: input.providerSettings.accountFallback,
				accountStrategy: input.providerSettings.accountStrategy,
				...(pool.accountOrder === undefined ? {} : { accountOrder: pool.accountOrder }),
				...(input.preferredAccount === undefined ? {} : { preferredAccount: input.preferredAccount }),
				now: activeBoundary.now(),
				...(input.model === undefined ? {} : { model: input.model }),
			}),
		runAttempt: async (slot) => {
			if (retryAccountName !== slot.name) standardWindow = false;
			retryAccountName = slot.name;
			const authLane = laneFor(pool, slot);
			const options = buildOptions(authLane);
			askedLegacyLongContext = asksLegacyLongContext(options.model);
			const accounts = pool.accounts.map((account) => ({ ...account }));
			const prepared: PreparedSlot =
				slot.store === "claude-cli"
					? await prepareClaudeCliSlot(pool, slot, { query: input.query, options, signal: input.signal })
					: prepareEnvSlot(pool, slot);
			options.env = { ...prepared.env, ...options.env };
			return createAttemptMessages(input, {
				accountName: slot.name,
				accounts,
				authLane,
				pinSource: input.pinnedAccount !== undefined ? "cli" : pool.pinSource,
				options,
				credentialDigest: prepared.credentialDigest,
				...(prepared.verifyInitialization === undefined
					? {}
					: { verifyInitialization: prepared.verifyInitialization }),
			});
		},
		classify: (error) => classifyForRequest(error, askedLegacyLongContext),
		...(input.sessionId === undefined ? {} : { sessionKey: input.sessionId }),
		onLongContextRefused,
		store: pool.store,
		providerId: ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
		...(input.model === undefined ? {} : { model: input.model }),
		now: activeBoundary.now,
		errorFromEvent: sdkFailure,
		isVisibleDelta: visibleSdkMessage,
		signal,
		persistBlocks: input.probe === true ? false : ownStore,
		onFailover: ({ account, nextAccount, classification }) => {
			if (input.probe === true) return;
			emitProviderAccountsChanged(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID);
			if (nextAccount) {
				emitProviderAccountFailover(
					ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
					account.name,
					nextAccount.name,
					classification.kind,
				);
			}
		},
	});
}
