/**
 * The resident skeleton of a loaded session entry (senpi#7746). A paged load keeps each entry as what the session reads
 * synchronously after load and replaces everything else with the entry's page token: memory then grows with the entry
 * count, not with the file's bytes. A message keeps its scalar fields and usage; an assistant's content keeps one
 * `{ type, id }` per tool call at its index (a tool result appended after a restart finds its call's part by id) and the
 * token elsewhere. Other objects keep their keys with long strings paged; a large list is paged whole. System prompts
 * (a system message and a compaction's `systemMessage`) stay whole: `appendCompaction` copies the live one
 * synchronously.
 */
import { pageTokenOf } from "./session-file-pages.ts";
import type { FileEntry } from "./session-manager.ts";

/** A longer string stays on disk: ids, keys, roles, model names and timestamps all fit. */
const MAX_RESIDENT_CHARS = 64;
/** A bulk container larger than this (counted in characters and keys) is paged as one value. */
const MAX_RESIDENT_CONTAINER = 256;
/** Top-level fields the session reads structurally, from the skeleton; they are never paged. */
const STRUCTURAL_FIELDS: ReadonlySet<string> = new Set([
	"type",
	"id",
	"parentId",
	"timestamp",
	"targetId",
	"fromId",
	"firstKeptEntryId",
	"customType",
	"label",
	"name",
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Whether `value` is larger than `limit`, counting characters of its strings and its keys; stops at the limit. */
function exceeds(value: unknown, limit: number): boolean {
	let size = 0;
	const walk = (item: unknown): boolean => {
		if (typeof item === "string") size += item.length;
		else if (isObject(item)) {
			for (const [key, child] of Object.entries(item)) {
				size += key.length + 2;
				if (size > limit || walk(child)) return true;
			}
		} else size += 8;
		return size > limit;
	};
	return walk(value);
}

/** Short values many entries repeat; a load keeps one copy of each instead of one per entry. */
const INTERNED_FIELDS: ReadonlySet<string> = new Set([
	"type",
	"role",
	"api",
	"provider",
	"model",
	"modelId",
	"stopReason",
	"rawStopReason",
	"toolName",
	"customType",
	"thinkingLevel",
	"providerThinkingLevel",
	"reason",
]);

/** The skeleton of `entry` holding `token`; undefined when the entry is small enough to stay whole. */
export function skeletonOf<T extends FileEntry>(entry: T, token: string, interned: Map<string, string>): T | undefined {
	if (!exceeds(entry, MAX_RESIDENT_CONTAINER) || (entry.type === "message" && entry.message.role === "system"))
		return undefined;
	return new SkeletonBuilder(token, interned).entry(entry);
}

/**
 * The entry a skeleton stands for: its line as the file holds it, with the skeleton's top-level fields on top. Those
 * are the mirror's structure (a rewrite may have moved an entry's parent) and win; everything nested comes from the
 * line, which the skeleton only summarized.
 */
export function overlaySkeleton<T extends FileEntry>(skeleton: T, line: FileEntry, token: string): T {
	const entry: Record<string, unknown> = { ...line };
	for (const [key, value] of Object.entries(skeleton)) {
		if (value !== token && !isObject(value)) entry[key] = value;
	}
	return entry as T;
}

/** The page token `value` holds, if any. */
function pageTokenIn(value: unknown): string | undefined {
	if (typeof value === "string") return pageTokenOf(value) === undefined ? undefined : value;
	if (!isObject(value)) return undefined;
	for (const item of Object.values(value)) {
		const token = pageTokenIn(item);
		if (token !== undefined) return token;
	}
	return undefined;
}

/**
 * What a trimmed mirror's whole history keeps of an entry outside the live window (senpi#7746): only its ids, type and
 * timestamp, with its page token where the skeleton held it. Nothing reads such an entry synchronously; a whole-history
 * read fills it from its line. An entry that holds no page token is kept as it is.
 */
export function historyStub<T extends FileEntry>(skeleton: T): T {
	if (skeleton.type === "session") return skeleton;
	const stub = { type: skeleton.type, id: skeleton.id, parentId: skeleton.parentId, timestamp: skeleton.timestamp };
	let found = false;
	for (const [key, value] of Object.entries(skeleton)) {
		const token = pageTokenIn(value);
		if (token === undefined) continue;
		Reflect.set(stub, key, token);
		found = true;
		break;
	}
	return found && isStubOf(stub, skeleton) ? stub : skeleton;
}

function isStubOf<T extends FileEntry>(stub: object, skeleton: T): stub is T {
	return "id" in stub && stub.id === skeleton.id;
}

/**
 * Builds one entry's skeleton: what the session reads synchronously after load stays, everything else is the entry's
 * page token. A message keeps its scalar fields and usage; an assistant's content keeps one `{ type, id }` per tool
 * call at its index (a tool result appended after a restart finds its call's part by id) and the token elsewhere. Other
 * objects keep their keys with long strings paged; a large list is paged whole. Undefined when nothing was paged.
 */
class SkeletonBuilder {
	private readonly token: string;
	private readonly interned: Map<string, string>;
	private paged = false;

	constructor(token: string, interned: Map<string, string>) {
		this.token = token;
		this.interned = interned;
	}

	entry<T extends FileEntry>(entry: T): T | undefined {
		const skeleton = { ...entry };
		for (const [key, value] of Object.entries(entry)) {
			if (key === "systemMessage") continue;
			const next =
				key === "message" && isObject(value)
					? this.message(value)
					: key === "content"
						? this.bulk(value)
						: this.value(key, value, STRUCTURAL_FIELDS.has(key));
			Reflect.set(skeleton, key, next);
		}
		return this.paged ? skeleton : undefined;
	}

	private message(message: Record<string, unknown>): Record<string, unknown> {
		const skeleton: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(message)) {
			if (key === "usage") skeleton[key] = value;
			else if (key === "content")
				skeleton[key] =
					message.role === "assistant" && Array.isArray(value)
						? value.map((part) => this.assistantPart(part))
						: this.bulk(value);
			else if (isObject(value)) skeleton[key] = this.pageOut();
			else skeleton[key] = this.value(key, value, false);
		}
		return skeleton;
	}

	private assistantPart(part: unknown): unknown {
		if (!isObject(part) || part.type !== "toolCall" || typeof part.id !== "string") return this.pageOut();
		this.paged = true;
		const call: Record<string, unknown> = { type: this.intern("toolCall"), id: part.id };
		if (typeof part.runtimeItemKey === "string") call.runtimeItemKey = part.runtimeItemKey;
		return call;
	}

	/** A body: kept when it is a short string, otherwise the token. */
	private bulk(value: unknown): unknown {
		return typeof value === "string" && value.length <= MAX_RESIDENT_CHARS ? value : this.pageOut();
	}

	private value(key: string, value: unknown, structural: boolean): unknown {
		if (typeof value === "string") {
			if (structural || value.length <= MAX_RESIDENT_CHARS)
				return INTERNED_FIELDS.has(key) ? this.intern(value) : value;
			return this.pageOut();
		}
		if (!isObject(value)) return value;
		if (Array.isArray(value) && exceeds(value, MAX_RESIDENT_CONTAINER)) return this.pageOut();
		const copy: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
		for (const [childKey, child] of Object.entries(value))
			Reflect.set(copy, childKey, this.value(childKey, child, false));
		return copy;
	}

	private pageOut(): string {
		this.paged = true;
		return this.token;
	}

	private intern(value: string): string {
		const known = this.interned.get(value);
		if (known !== undefined) return known;
		this.interned.set(value, value);
		return value;
	}
}
