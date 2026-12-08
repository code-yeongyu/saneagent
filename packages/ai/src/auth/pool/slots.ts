import { LEGACY_PROVIDER_IDS } from "../../legacy-provider-ids.ts";
import type { ProviderEnv } from "../../types.ts";
import type { AccountLoginReceipt, Credential, OAuthAuth, OAuthCredential, OAuthCredentials } from "../types.ts";

export type { Credential };

export const DEFAULT_SLOT_NAME = "default";

export type CredentialSlotSource = "login" | "import" | "env";

/** The named OAuth fields a slot carries; no index signature, so a misspelled slot field does not compile. */
type SlotOAuthFields = Pick<
	OAuthCredential,
	| "refresh"
	| "access"
	| "expires"
	| "route"
	| "issuer"
	| "subject"
	| "clientId"
	| "email"
	| "idToken"
	| "scopes"
	| "planUsageEnabled"
	| "loginId"
>;

export type CredentialSlot = Partial<SlotOAuthFields> & {
	/** Immutable operational identity. */
	name: string;
	/** Optional presentation metadata; never used for credential selection. */
	displayName?: string;
	source?: CredentialSlotSource;
	key?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	/** Provider-scoped values this account carries (a Kimi region, a Cloudflare account id). */
	env?: ProviderEnv;
	/** The account signed out: its tokens are cleared and rotation never hands it to a session. */
	signedOut?: boolean;
	/** Hash binding the slot's last completed refresh input to its current token values (senpi#3407). */
	refreshContinuity?: string;
};

const OAUTH_ACCOUNT_FIELDS = [
	"route",
	"issuer",
	"subject",
	"clientId",
	"email",
	"idToken",
	"scopes",
	"planUsageEnabled",
	"signedOut",
	"refreshContinuity",
] as const;

/** Replace account metadata as a unit; an absent field must not inherit a sibling's identity. */
function withOAuthAccountFields<T extends object>(target: T, source: OAuthCredentials | CredentialSlot): T {
	const next = { ...target };
	for (const field of OAUTH_ACCOUNT_FIELDS) {
		if (source[field] === undefined) Reflect.deleteProperty(next, field);
		else Reflect.set(next, field, source[field]);
	}
	return next;
}

export type PooledCredential = Credential & {
	accounts?: CredentialSlot[];
	pinned?: string;
	/** User order: these accounts are tried first, in this order, after a pin (senpi#3591). */
	order?: string[];
};

const SLOT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function assertValidSlotName(name: string): void {
	if (!SLOT_NAME_PATTERN.test(name)) {
		throw new Error(
			`Invalid account name '${name}': use letters, digits, '-' or '_', starting with a letter or digit`,
		);
	}
}

const UNSAFE_DISPLAY_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Labels are bounded in terminal columns, not UTF-16 code units: 80 code units
 * of CJK render ~170 columns, which no footer segment can hold, while 41 emoji
 * render 82 columns yet count 82 code units. The bound is what the footer's
 * parenthesised provider segment can carry alongside a provider id.
 */
export const DISPLAY_NAME_MAX_COLUMNS = 32;

/** Code points that advance a cell without painting anything a user can see. */
const BLANK_DISPLAY_CHARACTER = /^[\s\p{M}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]$/u;
/** Invisible code points that are not whitespace, so trimming never removes them. */
const INVISIBLE_DISPLAY_CHARACTER = /^[\p{M}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]$/u;
const WIDE_DISPLAY_CHARACTER =
	/^(?:[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}]|[\u{20000}-\u{3fffd}])$/u;

/**
 * Latin lookalikes for the Cyrillic letters a homoglyph label would use. Folded
 * only for the uniqueness comparison; the stored label keeps the user's script.
 */
const CYRILLIC_LOOKALIKES: Record<string, string> = {
	"\u0430": "a",
	"\u0432": "b",
	"\u0435": "e",
	"\u043a": "k",
	"\u043c": "m",
	"\u043d": "h",
	"\u043e": "o",
	"\u0440": "p",
	"\u0441": "c",
	"\u0442": "t",
	"\u0443": "y",
	"\u0445": "x",
	"\u0455": "s",
	"\u0456": "i",
	"\u0458": "j",
};

const displayNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Terminal columns a label occupies, measured per grapheme cluster. */
export function displayNameColumns(value: string): number {
	let columns = 0;
	for (const { segment } of displayNameGraphemes.segment(value)) {
		const codePoint = segment.codePointAt(0);
		if (codePoint === undefined) continue;
		const base = String.fromCodePoint(codePoint);
		if (INVISIBLE_DISPLAY_CHARACTER.test(base)) continue;
		columns += WIDE_DISPLAY_CHARACTER.test(base) || segment.includes("\ufe0f") ? 2 : 1;
	}
	return columns;
}

/** The stored form: NFC, trimmed, internal whitespace runs collapsed to one space. */
function normalizeDisplayName(value: string): string {
	return value.normalize("NFC").trim().replace(/\s+/gu, " ");
}

/**
 * Comparison key for "unique per provider": compatibility-folded (fullwidth and
 * other compatibility forms), case-folded, invisible code points dropped, and
 * Cyrillic lookalikes mapped to Latin, so two labels that render identically
 * cannot both be stored.
 */
function displayNameKey(value: string): string {
	return [...normalizeDisplayName(value).normalize("NFKC").toLowerCase()]
		.filter((character) => !INVISIBLE_DISPLAY_CHARACTER.test(character))
		.map((character) => CYRILLIC_LOOKALIKES[character] ?? character)
		.join("");
}

/** Treat persisted metadata as untrusted presentation input. */
export function accountDisplayName(value: unknown): string | undefined {
	if (typeof value !== "string" || UNSAFE_DISPLAY_CHARACTERS.test(value)) return undefined;
	const normalized = normalizeDisplayName(value);
	const characters = [...normalized];
	// A leading combining mark glues the label onto whatever precedes it, and a
	// label made only of blank-rendering code points is indistinguishable from none.
	if (characters.length === 0 || /^\p{M}$/u.test(characters[0])) return undefined;
	if (characters.every((character) => BLANK_DISPLAY_CHARACTER.test(character))) return undefined;
	return displayNameColumns(normalized) <= DISPLAY_NAME_MAX_COLUMNS ? normalized : undefined;
}

export function accountLabel(account: { name: string; displayName?: string }): string {
	const displayName = accountDisplayName(account.displayName);
	return displayName === undefined ? account.name : `${displayName} (${account.name})`;
}

/** Pure metadata update; callers serialize this against the latest stored credential. */
export function renameSlotDisplayName(
	credential: PooledCredential,
	name: string,
	value: string | null,
): PooledCredential {
	assertValidSlotName(name);
	const accounts = Array.isArray(credential.accounts) ? credential.accounts : listSlots(credential);
	const target = accounts.find((slot) => slot.name === name);
	if (!target) throw new Error(`Stored provider account not found: ${name}`);
	if (target.source === "env") throw new Error(`Environment provider account cannot be renamed: ${name}`);
	const displayName = value === null ? undefined : accountDisplayName(value);
	if (value !== null && displayName === undefined) {
		throw new Error(
			`Display name must be 1-${DISPLAY_NAME_MAX_COLUMNS} terminal columns of visible text without control or formatting characters.`,
		);
	}
	if (
		displayName !== undefined &&
		accounts.some(
			(slot) =>
				slot.name !== name &&
				displayNameKey(accountDisplayName(slot.displayName) ?? "") === displayNameKey(displayName),
		)
	) {
		throw new Error("Display name is already used by another account for this provider.");
	}
	return {
		...credential,
		accounts: accounts.map((slot) => {
			if (slot.name !== name) return slot;
			const { displayName: _displayName, ...unchanged } = slot;
			return displayName === undefined ? unchanged : { ...unchanged, displayName };
		}),
	};
}

function storedSlots(credential: PooledCredential): CredentialSlot[] {
	return Array.isArray(credential.accounts) ? credential.accounts : [];
}

function credentialSlotEnv(credential: Credential): { env: ProviderEnv } | Record<string, never> {
	const value = credential.env;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	const env: ProviderEnv = {};
	for (const [name, entry] of Object.entries(value)) {
		if (typeof entry !== "string") return {};
		env[name] = entry;
	}
	return { env };
}

function slotFromFlatCredential(credential: PooledCredential): CredentialSlot {
	return slotFromFlatCredentialNamed(credential, DEFAULT_SLOT_NAME);
}

/**
 * A flat credential written by a build predating pools is read as a one-slot pool
 * without writing anything back; the caller decides whether a write ever happens.
 */
export function listSlots(credential: PooledCredential | undefined): CredentialSlot[] {
	if (!credential) return [];
	const slots = storedSlots(credential);
	return slots.length > 0 ? [...slots] : [slotFromFlatCredential(credential)];
}

function signedOutMaterial(value: { signedOut?: boolean; access?: string; refresh?: string; key?: string }): boolean {
	return value.signedOut === true || (!value.access && !value.refresh && value.key === undefined);
}

/**
 * An OAuth registration a sign-out left behind: the flat fields and every pooled account are signed out or hold no
 * material, so no request can resolve against it. It is kept for re-login, never counted as configured (senpi#6884).
 */
export function isSignedOutRegistration(credential: PooledCredential | undefined): boolean {
	return (
		credential?.type === "oauth" && signedOutMaterial(credential) && storedSlots(credential).every(signedOutMaterial)
	);
}

export function findSlot(credential: PooledCredential | undefined, name: string): CredentialSlot | undefined {
	return listSlots(credential).find((slot) => slot.name === name);
}

function sameSiwcRegistration(credential: OAuthCredential, slot: CredentialSlot): boolean {
	return (
		credential.route === "siwc" &&
		slot.route === "siwc" &&
		(["issuer", "subject", "clientId"] as const).every(
			(field) =>
				typeof credential[field] === "string" &&
				credential[field].trim() !== "" &&
				credential[field] === slot[field],
		)
	);
}

/** Finds the single slot represented by the flat OAuth credential, if it can be identified. */
export function findFlatOAuthSlot(
	credential: OAuthCredential,
	accountIdentity?: OAuthAuth["accountIdentity"],
): CredentialSlot | undefined {
	const slots = listSlots(credential);
	const tokenMatches = slots.filter(
		(slot) =>
			(credential.access !== "" && slot.access === credential.access) ||
			(credential.refresh !== "" && slot.refresh === credential.refresh),
	);
	if (tokenMatches.length > 0) return tokenMatches.length === 1 ? tokenMatches[0] : undefined;
	if (credential.route === "siwc") {
		const registrations = slots.filter((slot) => sameSiwcRegistration(credential, slot));
		return registrations.length === 1 ? registrations[0] : undefined;
	}
	if (!accountIdentity || !credential.access) return undefined;
	const identity = accountIdentity(credential);
	if (!identity) return undefined;
	const identityMatches = slots.filter(
		(slot) =>
			slot.route !== "siwc" &&
			typeof slot.access === "string" &&
			slot.access !== "" &&
			accountIdentity({ access: slot.access }) === identity,
	);
	return identityMatches.length === 1 ? identityMatches[0] : undefined;
}

/**
 * Replaces or appends one slot while every sibling, the pin, and the flat
 * top-level credential survive untouched. The flat fields stay as written so a
 * build that ignores `accounts` still authenticates from them.
 */
export function upsertSlot(credential: PooledCredential | undefined, slot: CredentialSlot): PooledCredential {
	assertValidSlotName(slot.name);
	const base: PooledCredential =
		credential ??
		(slot.access !== undefined || slot.refresh !== undefined
			? { type: "oauth", access: slot.access ?? "", refresh: slot.refresh ?? "", expires: slot.expires ?? 0 }
			: { type: "api_key", key: slot.key });
	const existing = listSlots(base);
	const index = existing.findIndex((candidate) => candidate.name === slot.name);
	const accounts =
		index >= 0
			? existing.map((candidate) => (candidate.name === slot.name ? { ...candidate, ...slot } : candidate))
			: [...existing, slot];
	return { ...base, accounts };
}

/** Whether the flat top-level fields are this slot's material rather than a sibling's. */
function slotMirrorsFlat(credential: PooledCredential, slot: CredentialSlot): boolean {
	if (credential.type === "oauth") return slot.access === credential.access || slot.refresh === credential.refresh;
	return slot.key === credential.key;
}

/** Rewrites the flat top-level projection to carry the given slot's material. */
function projectFlatFields(credential: PooledCredential, slot: CredentialSlot): PooledCredential {
	const env = slot.env === undefined ? {} : { env: slot.env };
	if (credential.type === "oauth") {
		if (slot.access === undefined || slot.refresh === undefined || slot.expires === undefined) return credential;
		return withOAuthAccountFields(
			{ ...credential, access: slot.access, refresh: slot.refresh, expires: slot.expires, ...env },
			slot,
		);
	}
	return { ...credential, key: slot.key, ...env };
}

/**
 * Removes one slot. The credential is dropped entirely once its last slot is gone,
 * and a pin naming the removed slot is cleared so selection never points at a slot
 * that no longer exists.
 *
 * When the removed slot was the one the flat top-level fields projected, those
 * fields are re-projected from the first survivor. Without that the pool keeps
 * authenticating with the deleted account's material: a credential with a single
 * remaining slot does not enter the rotation path, so ordinary requests resolve
 * the flat projection and would keep using exactly the account the user removed.
 * `accounts` is preserved either way, so the entry stays a pool.
 */
export function removeSlot(credential: PooledCredential | undefined, name: string): PooledCredential | undefined {
	if (!credential) return undefined;
	const existing = listSlots(credential);
	const removed = existing.find((slot) => slot.name === name);
	const accounts = existing.filter((slot) => slot.name !== name);
	if (accounts.length === 0) return undefined;
	const reprojected =
		removed && slotMirrorsFlat(credential, removed) ? projectFlatFields(credential, accounts[0]) : credential;
	const next: PooledCredential = { ...reprojected, accounts };
	if (next.pinned === name) delete next.pinned;
	return next;
}

export function pinSlot(credential: PooledCredential, name: string): PooledCredential {
	assertValidSlotName(name);
	return { ...credential, pinned: name };
}

/**
 * Projects one named slot onto the flat credential shape for request-scoped
 * resolution; pool bookkeeping fields are stripped so provider handlers see a
 * plain credential and never write pool state back through the projection.
 */
export function projectSlot(credential: PooledCredential | undefined, name: string): Credential | undefined {
	if (!credential) return undefined;
	const slot = findSlot(credential, name);
	if (!slot) return undefined;
	const { accounts: _accounts, pinned: _pinned, order: _order, ...flat } = credential;
	const env = slot.env === undefined ? {} : { env: slot.env };
	if (flat.type === "oauth") {
		if (slot.access === undefined || slot.refresh === undefined || slot.expires === undefined) return undefined;
		return withOAuthAccountFields(
			{ ...flat, access: slot.access, refresh: slot.refresh, expires: slot.expires, ...env },
			slot,
		);
	}
	return { ...flat, key: slot.key, ...env };
}

function slotFromFlatCredentialNamed(credential: Credential, name: string): CredentialSlot {
	if (credential.type === "oauth") {
		return withOAuthAccountFields(
			{
				name,
				source: "login" as const,
				access: credential.access,
				refresh: credential.refresh,
				expires: credential.expires,
				...credentialSlotEnv(credential),
			},
			credential,
		);
	}
	return { name, source: "login", key: credential.key, ...credentialSlotEnv(credential) };
}

function nextLoginSlotName(credential: PooledCredential): string {
	const taken = new Set(listSlots(credential).map((slot) => slot.name));
	for (let index = 2; index < 1000; index++) {
		const candidate = `login-${index}`;
		if (!taken.has(candidate)) return candidate;
	}
	throw new Error("Credential pool is full");
}

function providedSlots(credential: Credential): CredentialSlot[] | undefined {
	const accounts = (credential as PooledCredential).accounts;
	return Array.isArray(accounts) && accounts.length > 0 ? accounts : undefined;
}

/**
 * Unions a provider-owned pool onto the value read under the credential lock.
 * `current` wins for every name it already holds: the provider built its
 * object from a snapshot taken BEFORE the interactive browser round trip, so a
 * sibling account that rotated its refresh token or earned a rate-limit block
 * during that window must not be rewound to the snapshot. Names that do not
 * exist yet are appended.
 *
 * The one exception is a same-name slot whose `expires` is strictly newer than
 * the stored slot's: that is this login refreshing an existing account in place
 * (re-login recovery of an auth-blocked slot), so it replaces the stored copy
 * together with any block fields it carried. A snapshot sibling is never newer
 * than what concurrent writers stored, so it still loses.
 */
function mergeProvidedPool(
	current: PooledCredential,
	existing: readonly CredentialSlot[],
	provided: readonly CredentialSlot[],
): PooledCredential {
	const providedByName = new Map(provided.map((slot) => [slot.name, slot]));
	let refreshed = false;
	const merged = existing.map((slot) => {
		const candidate = providedByName.get(slot.name);
		if (!candidate || !hasNewerMaterial(candidate, slot)) return slot;
		refreshed = true;
		return candidate;
	});
	const known = new Set(existing.map((slot) => slot.name));
	const added = provided.filter((slot) => !known.has(slot.name));
	return added.length === 0 && !refreshed ? current : { ...current, accounts: [...merged, ...added] };
}

function hasNewerMaterial(candidate: CredentialSlot, stored: CredentialSlot): boolean {
	return candidate.expires !== undefined && (stored.expires === undefined || candidate.expires > stored.expires);
}

/** A login tried to store an API-key credential whose `key` is blank or missing (#3867). */
export class EmptyApiKeyError extends Error {
	override readonly name = "EmptyApiKeyError";

	constructor() {
		super("Refusing to save an empty API key");
	}
}

/**
 * A reauthorization signed in a different ChatGPT account than the saved one it was started for (#5003). Nothing
 * is written: the selected account keeps its registration and the other sign-in is not silently swapped in.
 */
export class ReauthorizeAccountMismatchError extends Error {
	override readonly name = "ReauthorizeAccountMismatchError";

	readonly slotName: string;

	constructor(slotName: string) {
		super(
			`Signed in to a different ChatGPT account than '${slotName}'; nothing was changed. Sign in as that account, or add the other one as a new account.`,
		);
		this.slotName = slotName;
	}
}

/** True when an API-key credential names a `key` that is blank, whitespace or not a string. */
function hasBlankKey(credential: Credential): boolean {
	if (credential.type !== "api_key" || !Object.hasOwn(credential, "key")) return false;
	return typeof credential.key !== "string" || credential.key.trim() === "";
}

/** Drops a blank or missing `key` from an API-key credential; used only for providers that declare `keyOptional`. */
export function withoutBlankKey(credential: Credential): Credential {
	if (credential.type !== "api_key" || !hasBlankKey(credential)) return credential;
	const { key: _blank, ...rest } = credential;
	return rest;
}

/**
 * Throws `EmptyApiKeyError` when an API-key credential names a `key` that is not a non-empty
 * string. Env-only logins (AWS profile or credential chain, Vertex ADC) omit the field and pass.
 */
export function assertLoginKeyPresent(credential: Credential): void {
	if (hasBlankKey(credential)) throw new EmptyApiKeyError();
}

/**
 * Appends an unnamed flat credential to a pool as a generated `login-N` slot.
 * An absent current entry keeps today's whole-write shape; a flat current entry
 * is promoted to a pool so the legacy credential stays reachable as `default`
 * instead of being overwritten by the second login.
 *
 * A login result that already carries its own populated `accounts` array is a
 * provider-owned pool, and a provider that already holds a POOL names the
 * account this login created itself. That pool is MERGED onto `current` rather
 * than written through: a pre-browser-flow snapshot must never overwrite what
 * concurrent writers stored meanwhile. A flat `current` keeps the whole-write
 * shape - the provider echoes the flat fields it read, so there is nothing to
 * preserve and the login must not be dropped on a name collision.
 *
 * `onAllocated` reports the account this login committed, so a caller can name
 * it in a receipt without re-reading storage.
 *
 * With `accountIdentity`, a flat OAuth login whose identity matches saved
 * accounts is a re-login of that account, not a new one (omo#9633): see
 * `replaceSameAccount`.
 */
type OnAllocated = (name: string, origin: AccountLoginReceipt["origin"]) => void;

export function appendLoginSlot(
	stored: PooledCredential | undefined,
	flat: Credential,
	onAllocated?: OnAllocated,
	options?: AppendLoginSlotOptions,
): Credential {
	assertLoginKeyPresent(flat);
	// A pool holds one kind: a login of the other kind replaces the credential instead of joining it
	// as a slot nothing can project (senpi#3448). The caller backs up what it replaces.
	const current = stored?.type === flat.type ? stored : undefined;
	const provided = providedSlots(flat);
	if (provided) {
		// Provider-owned envelopes identify an addition by immutable ID, never by
		// token equality or array position. Ambiguous envelopes have no receipt.
		const previous = new Set(
			(current && Array.isArray(current.accounts) ? current.accounts : listSlots(current)).map((slot) => slot.name),
		);
		const added = provided.filter((slot) => !previous.has(slot.name));
		if (added.length === 1 && SLOT_NAME_PATTERN.test(added[0].name) && added[0].source !== "env") {
			onAllocated?.(added[0].name, "provider");
		}
	}
	if (!current) {
		if (!provided) onAllocated?.(DEFAULT_SLOT_NAME, "generated");
		return flat;
	}
	const target =
		provided || options?.reauthorizeSlot === undefined ? undefined : findSlot(current, options.reauthorizeSlot);
	if (target) {
		assertSameReauthorizedAccount(target, flat, options?.accountIdentity);
		return restoreReauthorizedSlot(current, target, flat, onAllocated);
	}
	const storedAccounts = Array.isArray(current.accounts) ? current.accounts : undefined;
	if (!provided && "signedOut" in current && current.signedOut === true) {
		// Sign-out keeps only the registration for a later sign-in (senpi#5003 W7). A sign-in of that same SIWC
		// account restores it in place; another one takes over the flat projection as a new account, and a pin on
		// a signed-out account is dropped so selection cannot keep choosing the dead copy (senpi#5107).
		const same = findSameSiwcAccount(listSlots(current), flat);
		if (same && storedAccounts) return restoreReauthorizedSlot(current, same, flat, onAllocated);
		const name = storedAccounts ? nextLoginSlotName(current) : DEFAULT_SLOT_NAME;
		const base = storedAccounts ? upsertSlot(current, slotFromFlatCredentialNamed(flat, name)) : current;
		const next = { ...base, ...flat, ...(storedAccounts ? { accounts: base.accounts } : {}) };
		Reflect.deleteProperty(next, "signedOut");
		if (next.pinned !== undefined && storedAccounts?.some((slot) => slot.name === next.pinned && slot.signedOut)) {
			Reflect.deleteProperty(next, "pinned");
		}
		onAllocated?.(name, same ? "replaced" : "generated");
		return next;
	}
	if (provided) {
		// A pool merges onto the stored pool; a flat current keeps the whole-write
		// shape because the provider's accounts already carry this login.
		return storedAccounts ? signedInProjection(mergeProvidedPool(current, storedAccounts, provided)) : flat;
	}
	if (flat.type === "oauth" && flat.route === "siwc") {
		const existing = listSlots(current);
		const matched = findSameSiwcAccount(existing, flat);
		if (matched) {
			const replacement = {
				...slotFromFlatCredentialNamed(flat, matched.name),
				...(matched.displayName === undefined ? {} : { displayName: matched.displayName }),
			};
			const next = slotMirrorsFlat(current, matched) ? projectFlatFields(current, replacement) : current;
			onAllocated?.(matched.name, "replaced");
			if (!storedAccounts) return next;
			const pooled: PooledCredential = {
				...next,
				accounts: existing.map((slot) => (slot === matched ? replacement : slot)),
			};
			return pooled;
		}
	}
	// Sign in with ChatGPT names an account by its issuer, subject and issued client ID (matched above). Without
	// that tuple, a shared ChatGPT token identity is not the same SIWC sign-in, so the login is appended.
	const replaced =
		flat.type === "oauth" && flat.route === "siwc"
			? undefined
			: replaceSameAccount(current, flat, options?.accountIdentity, onAllocated);
	if (replaced) return replaced;
	const name = nextLoginSlotName(current);
	const next = upsertSlot(current, slotFromFlatCredentialNamed(flat, name));
	onAllocated?.(name, "generated");
	return next;
}

/**
 * The saved SIWC account a login signs in again: SIWC names an account by issuer, subject and issued client ID, which
 * a sign-out keeps. An environment account is configuration, never rewritten by a login.
 */
function findSameSiwcAccount(slots: readonly CredentialSlot[], flat: Credential): CredentialSlot | undefined {
	if (flat.type !== "oauth" || flat.route !== "siwc") return undefined;
	return slots.find(
		(slot) =>
			slot.source !== "env" &&
			slot.route === "siwc" &&
			(["issuer", "subject", "clientId"] as const).every(
				(field) => typeof flat[field] === "string" && flat[field].trim() !== "" && flat[field] === slot[field],
			),
	);
}

/** A whole signed-out pool that a provider-owned login gave a signed-in account projects that account again. */
function signedInProjection(pool: PooledCredential): PooledCredential {
	if (!("signedOut" in pool) || pool.signedOut !== true) return pool;
	const active = listSlots(pool).find((slot) => slot.signedOut !== true && slot.access && slot.refresh);
	if (!active) return pool;
	const next = projectFlatFields(pool, active);
	Reflect.deleteProperty(next, "signedOut");
	return next;
}

export type AppendLoginSlotOptions = {
	/** The provider's `OAuthAuth.accountIdentity`. */
	accountIdentity?: (credential: { access: string }) => string | undefined;
	/** `LoginOptions.reauthorizeSlot`: the saved account this login reauthorizes. */
	reauthorizeSlot?: string;
};

/**
 * A reauthorization of a named saved account rewrites that account and nothing else (#5003). A signed-out account
 * holds blank tokens, so neither the token-identity match nor the sign-in takeover can find it, and both used to
 * append a duplicate `login-N`. The account keeps its name, label and source and drops `signedOut`; the flat
 * projection moves to it when it carried that account or when the whole credential was signed out.
 */
/**
 * The identity a reauthorization must keep. SIWC names an account by issuer, subject and issued client ID, which a
 * sign-out keeps. A legacy Codex account is named by its token identity, or, once signed out and without a token,
 * by its workspace (`accountId`). A field the saved account never recorded cannot be compared and is not checked.
 */
function assertSameReauthorizedAccount(
	target: CredentialSlot,
	flat: Credential,
	accountIdentity: AppendLoginSlotOptions["accountIdentity"],
): void {
	if (flat.type !== "oauth") return;
	const saved = target as CredentialSlot & Record<string, unknown>;
	const fresh = flat as Credential & Record<string, unknown>;
	const differs = (field: string) =>
		typeof saved[field] === "string" &&
		saved[field] !== "" &&
		typeof fresh[field] === "string" &&
		saved[field] !== fresh[field];
	if ((saved.route ?? "codex") !== (flat.route ?? "codex")) throw new ReauthorizeAccountMismatchError(target.name);
	if (flat.route === "siwc") {
		if (["issuer", "subject", "clientId"].some(differs)) throw new ReauthorizeAccountMismatchError(target.name);
		return;
	}
	const savedIdentity =
		accountIdentity && typeof target.access === "string" && target.access !== ""
			? accountIdentity({ access: target.access })
			: undefined;
	const freshIdentity = accountIdentity?.(flat);
	if (savedIdentity !== undefined && freshIdentity !== undefined) {
		if (savedIdentity !== freshIdentity) throw new ReauthorizeAccountMismatchError(target.name);
		return;
	}
	if (differs("accountId")) throw new ReauthorizeAccountMismatchError(target.name);
}

function restoreReauthorizedSlot(
	current: PooledCredential,
	target: CredentialSlot,
	flat: Credential,
	onAllocated: OnAllocated | undefined,
): Credential {
	onAllocated?.(target.name, "replaced");
	if (!Array.isArray(current.accounts) || current.accounts.length === 0) return flat;
	const fresh: CredentialSlot = {
		...slotFromFlatCredentialNamed(flat, target.name),
		...(target.displayName === undefined ? {} : { displayName: target.displayName }),
		...(target.source === undefined ? {} : { source: target.source }),
	};
	const accounts = listSlots(current).map((slot) => (slot.name === target.name ? fresh : slot));
	const wholeSignedOut = "signedOut" in current && current.signedOut === true;
	const reproject = wholeSignedOut || slotMirrorsFlat(current, target);
	const next: PooledCredential = { ...(reproject ? projectFlatFields(current, fresh) : current), accounts };
	if (reproject) Reflect.deleteProperty(next, "signedOut");
	return next;
}

/**
 * A login of an account that is already saved rewrites that account instead of
 * appending another `login-N` copy of it. Appending kept the old copy, and once the
 * provider invalidated its token, session affinity kept choosing it (omo#9633).
 *
 * The first saved account with the login's identity keeps its name, label, source
 * and place and takes the fresh material; block fields stored on it are dropped,
 * since they described the old token. Later saved copies of the same account are
 * removed, and a pin or user order naming one moves to the kept name: their tokens
 * are older grants for the same account, which a re-login supersedes. The flat
 * projection is re-pointed only when it carried one of those copies. A lone flat
 * credential of the same account is simply overwritten, keeping today's shape.
 *
 * Returns `undefined` (append as before) when the provider reports no identity, the
 * login has none, or no saved account matches. Environment accounts never match.
 */
function replaceSameAccount(
	current: PooledCredential,
	flat: Credential,
	accountIdentity: AppendLoginSlotOptions["accountIdentity"],
	onAllocated: OnAllocated | undefined,
): Credential | undefined {
	if (!accountIdentity || flat.type !== "oauth") return undefined;
	const identity = accountIdentity(flat);
	if (identity === undefined) return undefined;
	const slots = listSlots(current);
	// A token identity names a ChatGPT account, not a sign-in: the legacy Codex route and Sign in with ChatGPT
	// hold separate grants for one person, so a login replaces only a slot on its own route (#5003).
	const route = flat.route ?? "codex";
	const matches = slots.filter(
		(slot) =>
			slot.source !== "env" &&
			(slot.route ?? "codex") === route &&
			slot.access !== undefined &&
			accountIdentity({ access: slot.access }) === identity,
	);
	const kept = matches[0];
	if (!kept) return undefined;
	if (!Array.isArray(current.accounts) || current.accounts.length === 0) {
		onAllocated?.(kept.name, "replaced");
		return flat;
	}
	// Built through the account-field projection, so the slot carries the login's account fields (legacy route only;
	// SIWC matches by tuple above); a hand-copied token triple dropped them (#5003).
	const fresh: CredentialSlot = {
		...slotFromFlatCredentialNamed(flat, kept.name),
		...(kept.displayName === undefined ? {} : { displayName: kept.displayName }),
		...(kept.source === undefined ? {} : { source: kept.source }),
	};
	const dropped = new Set(matches.slice(1).map((slot) => slot.name));
	const accounts = slots.flatMap((slot) => (slot === kept ? [fresh] : dropped.has(slot.name) ? [] : [slot]));
	const projected = matches.some((slot) => slotMirrorsFlat(current, slot))
		? projectFlatFields(current, fresh)
		: current;
	const next: PooledCredential = { ...projected, accounts };
	if (next.pinned !== undefined && dropped.has(next.pinned)) next.pinned = kept.name;
	if (next.order !== undefined) {
		const order = next.order.map((name) => (dropped.has(name) ? kept.name : name));
		next.order = order.filter((name, index) => order.indexOf(name) === index);
	}
	onAllocated?.(kept.name, "replaced");
	return next;
}

/**
 * Material a provider writes into the flat credential when the real token lives
 * outside auth.json (an SDK subprocess or a vendor CLI owns it): the literal
 * `<providerId>-managed` in both OAuth fields. It is a marker, never a token.
 */
export function managedSentinelMaterial(providerId: string): string {
	return `${providerId}-managed`;
}

const LEGACY_SENTINEL_MATERIALS: ReadonlyMap<string, string> = new Map(
	Object.entries(LEGACY_PROVIDER_IDS).map(([legacyId, canonicalId]) => [
		canonicalId,
		managedSentinelMaterial(legacyId),
	]),
);

/**
 * Every sentinel material a stored credential may legitimately carry for this
 * provider: the canonical `<providerId>-managed` plus the legacy material of
 * any renamed ancestor id, because credentials written before a rename keep
 * the old literal verbatim.
 */
export function managedSentinelMaterials(providerId: string): string[] {
	const materials = [managedSentinelMaterial(providerId)];
	const legacy = LEGACY_SENTINEL_MATERIALS.get(providerId);
	if (legacy !== undefined && !materials.includes(legacy)) materials.push(legacy);
	return materials;
}

/**
 * A POOL SLOT carrying that marker can never authenticate: `projectSlot` hands
 * it to the provider's `check`, which rejects it, and the request dies with
 * "Provider is not configured". Slots like that exist only because a shipped
 * build appended a provider-owned pool's flat sentinel as a generated `login-N`
 * slot.
 */
export function isManagedSentinelSlot(providerId: string, slot: CredentialSlot): boolean {
	const materials = managedSentinelMaterials(providerId);
	return materials.includes(slot.access ?? "") && slot.refresh === slot.access;
}

/**
 * Drops those poisoned slots from a stored credential, clearing a pin that
 * named one. Returns `undefined` when the credential holds none, so a caller
 * can tell a repair from a no-op and only rewrite storage when the bytes
 * actually change.
 */
export function repairManagedSentinelSlots(providerId: string, credential: Credential): PooledCredential | undefined {
	const pooled = credential as PooledCredential;
	if (!Array.isArray(pooled.accounts)) return undefined;
	const kept = pooled.accounts.filter((slot) => !isManagedSentinelSlot(providerId, slot));
	if (kept.length === pooled.accounts.length) return undefined;
	const repaired: PooledCredential = { ...pooled, accounts: kept };
	if (repaired.pinned !== undefined && !kept.some((slot) => slot.name === repaired.pinned)) delete repaired.pinned;
	return repaired;
}

/** Rotates a named slot and, only when identified as the same account, its flat projection. */
export function mergeRefreshedSlot(
	current: PooledCredential,
	name: string,
	refreshed: Credential,
	flatSlot?: CredentialSlot | null,
): Credential {
	if (refreshed.type !== "oauth" || current.type !== "oauth") return current;
	if (!Array.isArray(current.accounts) || current.accounts.length === 0) return mergeRefreshed(current, refreshed);
	const target = current.accounts.find((slot) => slot.name === name);
	if (!target) return current;
	const rotated = withOAuthAccountFields(
		{ access: refreshed.access, refresh: refreshed.refresh, expires: refreshed.expires },
		refreshed,
	);
	const accounts = current.accounts.map((slot) => (slot === target ? { ...slot, ...rotated } : slot));
	const matchedFlat = flatSlot === undefined ? findFlatOAuthSlot(current) : flatSlot;
	const mirrorsFlat = matchedFlat?.name === target.name;
	return mirrorsFlat ? { ...current, ...rotated, accounts } : { ...current, accounts };
}

/** Rotates the flat credential and its identified slot without guessing an account. */
export function mergeRefreshed(
	current: PooledCredential,
	refreshed: Credential,
	matchedSlot?: CredentialSlot | null,
): Credential {
	if (!Array.isArray(current.accounts) || current.accounts.length === 0) {
		return refreshed;
	}
	if (refreshed.type !== "oauth" || current.type !== "oauth") return refreshed;
	const target = matchedSlot === undefined ? findFlatOAuthSlot(current) : matchedSlot;
	const rotated = withOAuthAccountFields(
		{
			access: refreshed.access,
			refresh: refreshed.refresh,
			expires: refreshed.expires,
		},
		refreshed,
	);
	const accounts = target
		? current.accounts.map((slot) => (slot === target ? { ...slot, ...rotated } : slot))
		: current.accounts;
	return { ...current, ...rotated, accounts };
}
