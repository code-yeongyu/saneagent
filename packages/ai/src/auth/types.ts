import type { Api, Model, ProviderEnv, ProviderHeaders } from "../types.ts";

/**
 * Request auth for a single model request. If a value cannot be expressed as
 * `apiKey`, `headers`, `baseUrl`, or the credential's chat route, it is provider config, not auth.
 */
export interface ModelAuth {
	apiKey?: string;
	headers?: ProviderHeaders;
	baseUrl?: string;
	/** Credential-selected chat transport; absent preserves the selected model's API. */
	api?: Api;
	/** Request restrictions belonging to the selected credential's chat route. */
	compat?: Model<Api>["compat"];
}

/**
 * Stored api-key credential. `env` holds provider-scoped environment/config
 * values such as Cloudflare account/gateway ids.
 */
export interface ApiKeyCredential {
	type: "api_key";
	key?: string;
	env?: ProviderEnv;
	/** Random id the last sign-in wrote (`stampLogin`); a refresh keeps or drops it, never mints one. Not key material. */
	loginId?: string;
}

/** OAuth token data returned by extension compatibility flows. */
export interface OAuthCredentials {
	refresh: string;
	access: string;
	expires: number;
	/** Hash binding the last completed refresh input to these token values. */
	refreshContinuity?: string;
	/** ChatGPT slots without a route retain the legacy Codex protocol. */
	route?: "siwc" | "codex";
	[key: string]: unknown;
}

/** Stored canonical OAuth credential. */
export interface OAuthCredential extends OAuthCredentials {
	type: "oauth";
	/** Verified account identity, retained only by flows that validate an ID token. */
	subject?: string;
	/** Display metadata only; not proof of identity or workspace membership. */
	email?: string;
	issuer?: string;
	/** Issued OAuth client ID, not the dynamic registration entrypoint. */
	clientId?: string;
	/** Retained for a later id_token_hint; treat as secret credential material. */
	idToken?: string;
	scopes?: string[];
	/** SIWC plan permission; absent on credentials saved before permission tracking. */
	planUsageEnabled?: boolean;
	/** Random id the last sign-in wrote (`stampLogin`); a refresh keeps or drops it, never mints one. Not key material. */
	loginId?: string;
}

/** One type-tagged credential per provider — the shape of today's auth.json. */
export type Credential = ApiKeyCredential | OAuthCredential;

/** Non-secret credential metadata for account/status enumeration. */
export interface CredentialInfo {
	providerId: string;
	type: Credential["type"];
}

/** Optional cancellation for public auth and credential operations. */
export interface AuthOperationOptions {
	signal?: AbortSignal;
}

/** Secret-free outcome; callers can direct an unconfirmed user to ChatGPT Settings. */
export type OAuthRevocationResult = { status: "revoked" | "remote_revocation_unconfirmed" };

export interface LogoutOptions extends AuthOperationOptions {
	slotId?: string;
	/**
	 * Sign out only the sign-in the caller showed: the store compares this with the entry's `loginId` inside its
	 * write exclusion and, on any difference (a newer sign-in, none, or no id), refuses with `ModelsError`
	 * `stale_login` and changes nothing (senpi#7406). Absent keeps the unconditional sign-out.
	 */
	expectedLoginId?: string;
	/** Injectable backoff scheduler; production defaults to an abortable timer. */
	sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * App-owned credential storage, keyed by `Provider.id`, one entry per
 * provider; an entry may pool sibling slots under `accounts` while its flat
 * fields remain a valid credential. `modify` is the only write path, so every mutation is a
 * serialized read-modify-write. Persistent stores inject `withRefreshLock` to
 * serialize a session's exchange without holding the global write lock. The
 * app persists a credential after login via
 * `modify(provider.id, async () => credential)`. Login/logout orchestration
 * is app-owned.
 *
 * Error semantics: `read` resolves `undefined` for missing entries. Methods
 * reject only on storage failure; `Models` wraps such rejections in
 * `ModelsError` with code "auth". Best-effort stores that serve an in-memory
 * view and record persistence errors internally (like coding-agent's
 * AuthStorage) are valid implementations.
 */
export interface CredentialStore {
	/**
	 * Read the stored credential, possibly expired. Display/status use;
	 * resolved request auth comes from `Models.getAuth()`.
	 */
	read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined>;

	/**
	 * Read one pooled slot already projected onto the flat credential shape, as
	 * `projectSlot(await read(...), slotName)` would. Optional: a store that keeps
	 * configuration references in pooled keys implements it so a slot-scoped request
	 * resolves only the selected slot, never the flat key or a sibling.
	 */
	readSlot?(providerId: string, slotName: string, options?: AuthOperationOptions): Promise<Credential | undefined>;

	/**
	 * Optional session-scoped exclusion around read-latest -> exchange -> persist.
	 * Persistent stores serialize across processes, separately from `modify`, so
	 * unrelated accounts stay concurrent. The key is the provider and stable slot
	 * name, never token material. The callback's signal also aborts on lock loss;
	 * the lock stays held until the callback settles, including its final write.
	 */
	withRefreshLock?<T>(
		providerId: string,
		slotName: string,
		fn: (signal: AbortSignal) => Promise<T>,
		options?: AuthOperationOptions,
	): Promise<T>;

	/**
	 * List stored credential metadata without resolving or exposing secrets.
	 * Implementations must not execute configured API-key commands while listing.
	 */
	list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]>;

	/**
	 * Serialized write — the only write path. `fn` sees the current credential
	 * because correct writes (refresh, login-during-refresh) depend on it;
	 * return the new credential, or undefined to leave the entry unchanged.
	 * Mutual exclusion per provider id, cross-process too where the backing
	 * store supports it (e.g. a file lock). Resolves with the post-write
	 * credential. Rejections from `fn` propagate.
	 */
	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined>;

	/** Remove a credential (logout). Implementations serialize this against `modify`. */
	delete(providerId: string, options?: AuthOperationOptions): Promise<void>;

	/**
	 * Remove the entry only while its `loginId` equals `loginId`, under the same exclusion as `modify` and
	 * `delete`; resolves whether it was removed. Optional: a logout with `expectedLoginId` refuses on a store
	 * without it rather than removing unconditionally (senpi#7406).
	 */
	deleteLogin?(providerId: string, loginId: string, options?: AuthOperationOptions): Promise<boolean>;
}

/** Environment access for auth resolution. Injectable for tests and browsers. */
export interface AuthContext {
	env(name: string): Promise<string | undefined>;
	/** Check whether a file exists. Supports a leading `~`. Always false in browsers. */
	fileExists(path: string): Promise<boolean>;
}

/** Result of resolving auth for a model. */
export interface AuthResult {
	auth: ModelAuth;
	/** Provider-scoped environment/config values resolved from credentials and ambient context. */
	env?: ProviderEnv;
	/** Human-readable label for status UI: "ANTHROPIC_API_KEY", "OAuth", "~/.aws/credentials". */
	source?: string;
	/**
	 * Resolved only from a shared cloud credential chain (AWS profile/keys/roles, Google ADC)
	 * that exists for other tools too, not from a credential configured for this provider.
	 */
	ambient?: true;
	/**
	 * The provider's client authenticates the request itself at send time (AWS SDK signing, Google ADC,
	 * Anthropic workload identity federation), so `auth` carries no key or credential header although the
	 * provider is configured. Independent of `ambient`: a profile stored by `/login` is request-time auth
	 * the user configured for this provider (senpi#3840).
	 */
	requestTimeAuth?: true;
}

export interface AuthCheck {
	source?: string;
	type: "api_key" | "oauth";
	/** Same meaning as `AuthResult.ambient`. */
	ambient?: true;
}

export type AuthType = "api_key" | "oauth";

/**
 * Prompt shown to the user during login. `signal` lets the flow cancel a
 * pending prompt when an out-of-band event resolves the step, e.g. a
 * `manual_code` prompt raced against a callback server, aborted when the
 * callback wins.
 */
export type AuthPrompt = { signal?: AbortSignal } & (
	| { type: "text"; message: string; placeholder?: string }
	| { type: "secret"; message: string; placeholder?: string }
	| { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] }
	| { type: "manual_code"; message: string; placeholder?: string }
);

export interface AuthInfoLink {
	url: string;
	label?: string;
}

export type AuthEvent =
	| { type: "info"; message: string; links?: readonly AuthInfoLink[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

/** Secret-free receipt emitted only after the account write succeeds. */
export interface AccountLoginReceipt {
	readonly providerId: string;
	readonly name: string;
	/**
	 * `generated`: a new account named by the store; `provider`: a new account the provider named; `replaced`: the
	 * login signed a saved account in again, which keeps its name and display name (senpi#5107).
	 */
	readonly origin: "generated" | "provider" | "replaced";
}

/**
 * Login interaction callbacks serving both api-key and OAuth flows.
 *
 * `prompt()` returns the entered/selected string (`select` returns the option
 * id). Rejects on cancel/abort. `signal` aborts the whole login flow;
 * per-prompt cancellation uses `AuthPrompt.signal`.
 */
export interface AuthInteraction {
	signal?: AbortSignal;
	/** Absent for provider-owned envelopes without one unambiguous new slot ID. */
	onAccountCommitted?(receipt: AccountLoginReceipt): void;

	prompt(prompt: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
}

/** Normalized interaction passed to provider login implementations. */
export type ProviderAuthInteraction = Omit<AuthInteraction, "onAccountCommitted"> & { signal: AbortSignal };

/**
 * Api-key auth: stored key/provider env plus ambient sources (env vars, AWS
 * profiles, ADC files). Ambient-only providers omit `login`.
 */
export interface ApiKeyAuth {
	/** Display name, e.g. "Anthropic API key". */
	name: string;

	/** Ambient compatibility adapter that must not outrank a stored OAuth credential. */
	ambientOnly?: boolean;

	/**
	 * A login may leave the key blank: the provider needs none (a local server such as llama.cpp) or its
	 * `resolve` falls back to an ambient key while the login stores other env (Kimi's region + KIMI_API_KEY).
	 * `Models.login` then drops the blank key; without this flag it refuses one with `EmptyApiKeyError` (#3867).
	 * Only `Models.login` reads it: `AuthStorage.set` and RPC `login_api_key` always require a key.
	 */
	keyOptional?: boolean;

	/** Interactive setup (prompt for key/provider env). Absent = ambient-only. */
	login?(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential>;

	/**
	 * Optional side-effect-free availability check. Use this when `resolve()` may
	 * execute commands or perform other request-time work. Missing means Models
	 * checks availability by resolving auth.
	 */
	check?(input: {
		ctx: AuthContext;
		credential?: ApiKeyCredential;
		signal: AbortSignal;
	}): Promise<AuthCheck | undefined>;

	/**
	 * Resolve auth from the stored credential and/or ambient sources, merging
	 * per field (`credential.key ?? env("...")`, `credential.env?.NAME ?? env("...")`).
	 * undefined = not configured. Resolution is provider-scoped; model-specific
	 * endpoint preparation happens after auth has been resolved.
	 */
	resolve(input: {
		ctx: AuthContext;
		credential?: ApiKeyCredential;
		signal: AbortSignal;
	}): Promise<AuthResult | undefined>;
}

/** App-supplied context for `Models.login`. */
export interface LoginOptions {
	/** Configured product display name, consistent across installations of this app. */
	appName?: string;
	/**
	 * The explicitly selected saved account for reauthorization. Omit when adding
	 * an account; callers must not infer this from the provider's active credential.
	 */
	reauthorize?: OAuthCredential;
	/**
	 * The saved account name of `reauthorize`. The login then restores that account in place, signed-out ones
	 * included, instead of matching by token or appending another `login-N` copy of it.
	 */
	reauthorizeSlot?: string;
	/**
	 * Returns the stable ID of this app installation, e.g. sent to OpenAI as its
	 * agent host ID. Called only by login flows that need it, so apps can create
	 * the ID on first use and must return the same ID on every later call.
	 */
	getDeviceId?: () => string;
	/**
	 * Ask the saved SIWC account in `reauthorize` to consent to ChatGPT plan usage. It is a reauthorization, so it
	 * keeps that account's issued client, hints, and client and subject checks; without `reauthorize` it is refused.
	 */
	planUsageConsent?: boolean;
}

/**
 * OAuth auth. The `refresh`/`toAuth` split lets `Models` own the locked
 * refresh pattern: `refresh` produces a credential, `toAuth` derives request
 * auth from whatever credential ends up stored.
 */
export interface OAuthAuth {
	/** Display name, e.g. "Anthropic (Claude Pro/Max)". */
	name: string;

	/** Whether access through this auth method is backed by a provider subscription. */
	isSubscription?: boolean;

	/** Selector label for the OAuth login option, e.g. "Sign in with SuperGrok or X Premium". */
	loginLabel?: string;

	/**
	 * HTTP statuses with which the provider refuses a stored access token before its
	 * own expiry says so (GitHub Copilot revokes its short-lived token server-side and
	 * answers 401/403). The runtime re-exchanges that exact token once and retries the
	 * request before surfacing the failure.
	 */
	rejectedTokenStatuses?: readonly number[];

	login(interaction: ProviderAuthInteraction, options?: LoginOptions): Promise<OAuthCredential>;

	/**
	 * Side-effect-free: the signed-in account a credential's own material belongs to, or `undefined`
	 * when it cannot tell. A login whose identity matches a saved account replaces that account's
	 * credential instead of being added beside it (`appendLoginSlot`). Must be synchronous and must
	 * not load the flow module, because it runs inside the credential store's write lock.
	 */
	accountIdentity?(credential: Pick<OAuthCredential, "access">): string | undefined;

	/**
	 * Exchange the refresh token. Network call; throws on failure
	 * (invalid_grant etc.). `Models` uses the injected session refresh lock,
	 * never the store's global write lock.
	 */
	refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>;

	/** End the renewable session before the caller clears local tokens. */
	revoke?(credential: OAuthCredential, options?: LogoutOptions): Promise<OAuthRevocationResult>;

	/**
	 * Optional side-effect-free availability check, mirroring `ApiKeyAuth.check`.
	 * Supply this when a stored OAuth credential does not by itself imply the
	 * provider is usable — for example a sentinel envelope that carries zero
	 * accounts. When absent, any stored OAuth credential counts as configured.
	 */
	check?(input: {
		ctx: AuthContext;
		credential?: OAuthCredential;
		signal: AbortSignal;
	}): Promise<AuthCheck | undefined>;

	/**
	 * Side-effect-free derivation of request auth from a valid credential.
	 * Covers per-credential baseUrl (GitHub Copilot). Async so lazy wrappers
	 * can load the implementation on first use.
	 */
	toAuth(credential: OAuthCredential): Promise<ModelAuth>;
}

/**
 * Provider auth. At least one of `apiKey`/`oauth` must be present: even
 * ambient-credential providers and keyless local servers provide `apiKey`
 * auth whose `resolve()` reports whether the provider is configured.
 */
export interface ProviderAuth {
	apiKey?: ApiKeyAuth;
	oauth?: OAuthAuth;
}
