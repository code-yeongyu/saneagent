import type { Credential } from "@earendil-works/pi-ai";
import { type CredentialKind, slotKind, unusedSlotKinds } from "@earendil-works/pi-ai/auth/pool/kinds";
import { listSlots } from "@earendil-works/pi-ai/auth/pool/slots";
import { readFileSync, writeFileSync } from "fs";
import { createHmac, randomBytes } from "node:crypto";
import type { AnthropicSubscriptionCredential } from "./extensions/builtin/anthropic-subscription/accounts.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./extensions/builtin/anthropic-subscription/provider-id.ts";
import {
	signInRequiredAccounts,
	signInRequiredMessage,
} from "./extensions/builtin/anthropic-subscription/sign-in-again.ts";

export const KIND_LABEL: Readonly<Record<CredentialKind, string>> = { oauth: "OAuth login", api_key: "API key" };

/** A credential problem the user should see once per change: `id` changes when the problem does. */
export type AuthNotice = {
	readonly id: string;
	readonly provider: string;
	readonly message: string;
	/** Shown at every start while the problem lasts, instead of once per change. */
	readonly repeats?: boolean;
};

/**
 * A notice as the store derives it. `material` (the slots the notice is about, keys included) stays in memory: the
 * seen record only ever holds a keyed digest of it, so a different key saved under the same slot name is a new
 * problem (senpi#3499).
 */
export type AuthNoticeSource = Omit<AuthNotice, "id"> & { readonly baseId: string; readonly material?: string };

/**
 * One notice per provider whose stored credential holds slots its type cannot use (senpi#3448).
 * Nothing is changed: which credential pays stays the user's choice, so the notice names the
 * unused login, where it still is, and the action that switches to it.
 */
function unusedLoginNotices(data: Record<string, Credential>): AuthNoticeSource[] {
	const notices: AuthNoticeSource[] = [];
	for (const [provider, credential] of Object.entries(data)) {
		if (typeof credential !== "object" || credential === null) continue;
		for (const kind of unusedSlotKinds(credential)) {
			const slots = listSlots(credential).filter((slot) => slotKind(slot) === kind);
			const inUse = KIND_LABEL[credential.type];
			const names = slots.map((slot) => slot.name).join(", ");
			notices.push({
				baseId: `${provider}:${kind}:${slots.map((slot) => slot.name).join(",")}`,
				material: JSON.stringify(slots),
				provider,
				message: `${provider}: an ${KIND_LABEL[kind]} saved earlier is stored next to your ${inUse} but is never used; the ${inUse} stays in use. It is still in auth.json (${names}); to switch to it, save it again with /login (the ${inUse} is backed up first).`,
			});
		}
	}
	return notices;
}

/**
 * One notice, at every start, while Claude subscription accounts from the retired sign-in still need a sign-in again
 * (senpi#4436); it repeats until they are signed in again or removed, so it is never marked seen.
 */
function signInRequiredNotices(data: Record<string, Credential>): AuthNoticeSource[] {
	const subscription = data[ANTHROPIC_SUBSCRIPTION_PROVIDER_ID] as AnthropicSubscriptionCredential | undefined;
	const accounts = Array.isArray(subscription?.accounts) ? subscription.accounts : [];
	const required = signInRequiredAccounts(accounts);
	if (required.length === 0) return [];
	return [
		{
			baseId: `${ANTHROPIC_SUBSCRIPTION_PROVIDER_ID}:sign-in-required:${required.map((entry) => entry.name).join(",")}`,
			provider: ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
			message: signInRequiredMessage(required),
			repeats: true,
		},
	];
}

export function credentialNoticeSources(data: Record<string, Credential>): AuthNoticeSource[] {
	return [...unusedLoginNotices(data), ...signInRequiredNotices(data)];
}

type SeenRecord = { readonly salt?: string; readonly ids: ReadonlySet<string> };

function parseSeenRecord(raw: string): SeenRecord {
	const parsed: unknown = JSON.parse(raw);
	const strings = (value: unknown) =>
		new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
	// Builds before senpi#3499 wrote a bare array of unsalted ids; none of them matches a keyed id, so they are pruned.
	if (Array.isArray(parsed)) return { ids: strings(parsed) };
	if (typeof parsed !== "object" || parsed === null) return { ids: new Set() };
	const record = parsed as { salt?: unknown; ids?: unknown };
	return { salt: typeof record.salt === "string" ? record.salt : undefined, ids: strings(record.ids) };
}

const sameIds = (a: ReadonlySet<string>, b: readonly string[]) => a.size === b.length && b.every((id) => a.has(id));

/**
 * The record of notices already shown, beside auth.json (or in memory for a store without a file). It holds a random
 * per-directory salt and HMAC digests of the notice material, never the material itself.
 */
export class SeenCredentialNotices {
	private memory: SeenRecord = { ids: new Set() };
	private writeFailureReported = false;
	/** Created by this store; kept so ids stay stable within the process even when it cannot be stored. */
	private createdSalt: string | undefined;

	private readonly path: string | undefined;
	private readonly recordError: (error: Error) => void;

	constructor(path: string | undefined, recordError: (error: Error) => void) {
		this.path = path;
		this.recordError = recordError;
	}

	pending(sources: readonly AuthNoticeSource[]): AuthNotice[] {
		const record = this.readRecord();
		return this.resolve(sources, record).filter((notice) => notice.repeats === true || !record.ids.has(notice.id));
	}

	/**
	 * Records `ids` as shown and drops ids of problems that no longer exist, even when nothing new is marked; the file
	 * is written only when that changes it. A failed write never throws: it is reported, and the notice may show again.
	 */
	mark(sources: readonly AuthNoticeSource[], ids: readonly string[]): void {
		const record = this.readRecord();
		const current = new Set(this.resolve(sources, record).map((notice) => notice.id));
		const seen = [...new Set([...record.ids, ...ids])].filter((id) => current.has(id));
		if (sameIds(record.ids, seen)) return;
		this.writeRecord({ salt: record.salt ?? this.createdSalt, ids: new Set(seen) });
	}

	/** A keyed id needs the directory's salt; the first one is created and stored before any id is handed out. */
	private resolve(sources: readonly AuthNoticeSource[], record: SeenRecord): AuthNotice[] {
		let salt = record.salt ?? this.createdSalt;
		return sources.map(({ baseId, material, ...notice }) => {
			if (material === undefined) return { ...notice, id: baseId };
			if (salt === undefined) {
				salt = randomBytes(32).toString("base64url");
				this.createdSalt = salt;
				this.writeRecord({ salt, ids: record.ids });
			}
			const digest = createHmac("sha256", salt).update(material).digest("base64url").slice(0, 22);
			return { ...notice, id: `${baseId}:${digest}` };
		});
	}

	/** A failed write never throws: it is reported once per store, and a notice may be shown again on the next start. */
	private writeRecord(record: SeenRecord): void {
		if (!this.path) {
			this.memory = record;
			return;
		}
		try {
			writeFileSync(this.path, JSON.stringify({ salt: record.salt, ids: [...record.ids] }, null, 2), {
				encoding: "utf-8",
				mode: 0o600,
			});
		} catch (error) {
			if (this.writeFailureReported) return;
			this.writeFailureReported = true;
			const reason = error instanceof Error ? error.message : String(error);
			this.recordError(
				new Error(
					`Could not record which credential notices were shown (${this.path}): ${reason}. They may be shown again on the next start; check that the file is writable.`,
				),
			);
		}
	}

	private readRecord(): SeenRecord {
		if (!this.path) return this.memory;
		try {
			return parseSeenRecord(readFileSync(this.path, "utf-8"));
		} catch {
			return { ids: new Set() };
		}
	}
}
