/**
 * The content-free form of a loaded session entry (senpi#7775). An opened session keeps every entry it loaded as a
 * skeleton: what the session core reads synchronously (its structure), with every piece of content left in the file.
 * A skeleton costs memory per entry, never per byte: an entry's content (message text, thinking, tool arguments and
 * results, summaries, extension payloads) comes back only through an awaited read, which parses the entry's line and
 * lays the skeleton's structure over it (`overlaySkeleton`).
 *
 * Every skeleton holds its line's index under `SKELETON_LINE_KEY` and its index's token under `SKELETON_PAGE_KEY`.
 * The token is one string shared by every skeleton of a load, and each content string a skeleton drops is replaced by
 * it too, so a dropped string costs no memory, keeps its field's truthiness, and can never be serialized in place of the
 * content: the resident store refuses a page token in every synchronous serialization. Repeated structural values
 * (types, roles, custom types, model names) are interned, so a skeleton holds about two strings of its own: its id and
 * its timestamp.
 */
import { ENGINE_PAUSED_ENTRY_TYPE } from "./engine-paused.ts";
import { ENGINE_TURN_START_ENTRY_TYPE } from "./engine-turn-limit.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "./extensions/session-control-types.ts";
import { hasUnsafeRetainedContent } from "./extensions/builtin/compaction/retained-message-safety.ts";
import { TTSR_INJECTION_CUSTOM_TYPE } from "./extensions/builtin/ttsr/types.ts";
import { SESSION_ARCHIVED_CUSTOM_TYPE } from "./session-archived.ts";
import type { FileEntry } from "./session-manager.ts";
import { SESSION_MOVED, SESSION_MOVED_IN, SESSION_RECLAIMED, SESSION_RELEASED } from "./session-move/ownership.ts";
import { SESSION_SETTLED_CUSTOM_TYPE } from "./session-settled.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "./stop-resume-directive.ts";

/** The keys a skeleton keeps its index's token and its line's index under; no session entry has fields of these names. */
const SKELETON_PAGE_KEY = "\u0000page";
const SKELETON_LINE_KEY = "\u0000line";

/**
 * `custom` entries whose `data` the session core folds synchronously: engine turn starts and pauses, the goal guard,
 * session ownership moves, and the archived and settled flags. Their data is small bookkeeping and stays resident.
 */
const STRUCTURAL_CUSTOM_DATA: ReadonlySet<string> = new Set([
	ENGINE_TURN_START_ENTRY_TYPE,
	ENGINE_PAUSED_ENTRY_TYPE,
	"goal-continuation-stopped",
	SESSION_RELEASED,
	SESSION_MOVED_IN,
	SESSION_MOVED,
	SESSION_RECLAIMED,
	SESSION_ARCHIVED_CUSTOM_TYPE,
	SESSION_SETTLED_CUSTOM_TYPE,
]);

/** `custom_message` entries whose `details` the session core reads synchronously (restart and turn-limit folds). */
const STRUCTURAL_MESSAGE_DETAILS: ReadonlySet<string> = new Set([
	TTSR_INJECTION_CUSTOM_TYPE,
	STOP_RESUME_CUSTOM_TYPE,
	SESSION_CONTROL_DELIVERY_TYPE,
]);

/** The string fields of a message the session core reads synchronously; every other string is content. */
const MESSAGE_STRUCTURE: ReadonlySet<string> = new Set([
	"role",
	"stopReason",
	"provider",
	"model",
	"api",
	"responseId",
	"toolCallId",
	"toolName",
	"customType",
]);

/** Top-level string fields that are content; every other top-level string is structure (ids, types, labels). */
const ENTRY_CONTENT: ReadonlySet<string> = new Set(["content", "summary"]);

/** Structural fields whose values repeat across a session (a small vocabulary): one string instance serves them all. */
const INTERNED: ReadonlySet<string> = new Set([
	"type",
	"customType",
	"role",
	"stopReason",
	"provider",
	"model",
	"api",
	"toolName",
	"name",
	"modelId",
	"thinkingLevel",
	"reason",
]);
const MAX_INTERNED = 4096;
const interned = new Map<string, string>();

function intern(key: string, value: string): string {
	if (!INTERNED.has(key)) return value;
	const held = interned.get(value);
	if (held !== undefined) return held;
	if (interned.size < MAX_INTERNED) interned.set(value, value);
	return value;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null;

/** The index token and line a skeleton or history stub names, or undefined for any other entry. */
export function skeletonLine(entry: unknown): { readonly token: string; readonly index: number } | undefined {
	if (!isObject(entry)) return undefined;
	const token: unknown = Reflect.get(entry, SKELETON_PAGE_KEY);
	const index: unknown = Reflect.get(entry, SKELETON_LINE_KEY);
	return typeof token === "string" && typeof index === "number" ? { token, index } : undefined;
}

/** Whether `entry` (or a message of one) is a skeleton or a history stub: its content is in the file only. */
export function isSkeleton(entry: unknown): boolean {
	return isObject(entry) && typeof Reflect.get(entry, SKELETON_PAGE_KEY) === "string";
}

/** A content part's type, and a tool call's identity; parts keep their content index, which call keys are keyed by. */
function partSkeleton(part: unknown): Json {
	if (!isObject(part)) return {};
	if (part.type !== "toolCall") return { type: typeof part.type === "string" ? intern("type", part.type) : part.type };
	const kept: Json = {
		type: "toolCall",
		id: part.id,
		name: typeof part.name === "string" ? intern("name", part.name) : part.name,
	};
	// The persisted call key is taken into the session's call-key table at load (RULING-127 (c)).
	if (part.runtimeItemKey !== undefined) kept.runtimeItemKey = part.runtimeItemKey;
	return kept;
}

function messageSkeleton(message: Json, token: string): Json {
	// System prompts are the session's live configuration, which a compaction copies synchronously; a message the
	// retained-context projection omits for being unsafe keeps every part that verdict reads.
	if (message.role === "system" || hasUnsafeRetainedContent([message as never])) return message;
	// Marked like its entry: a projection of the structure can tell this message holds no content (`isSkeleton`).
	const skeleton: Json = { [SKELETON_PAGE_KEY]: token };
	for (const [key, value] of Object.entries(message)) {
		if (typeof value === "string") {
			if (MESSAGE_STRUCTURE.has(key)) skeleton[key] = intern(key, value);
			else skeleton[key] = token;
		} else if (!isObject(value)) skeleton[key] = value;
	}
	if (message.role === "assistant")
		skeleton.content = Array.isArray(message.content) ? message.content.map(partSkeleton) : token;
	else skeleton.content = token;
	if (isObject(message.usage)) skeleton.usage = message.usage;
	if (isObject(message.details) && message.details.interrupted !== undefined)
		skeleton.details = { interrupted: message.details.interrupted };
	return skeleton;
}

/** The nested values of `entry` that are structure, by entry type. */
function nestedStructure(entry: Json, key: string, value: Json, token: string): unknown {
	switch (entry.type) {
		case "message":
			return key === "message" ? messageSkeleton(value, token) : undefined;
		case "compaction":
			if (key === "systemMessage") return value;
			if (key === "firstUserMessage" && isObject(value.message))
				return { entryId: value.entryId, message: messageSkeleton(value.message, token) };
			return key === "details" && value.retainedMessagePolicy !== undefined
				? { retainedMessagePolicy: value.retainedMessagePolicy }
				: undefined;
		case "context_edit":
			return key === "replacement" ? { content: token } : undefined;
		case "configuration_update":
		case "thinking_level_change":
			return value;
		case "custom":
			return key === "data" && STRUCTURAL_CUSTOM_DATA.has(String(entry.customType)) ? value : undefined;
		case "custom_message":
			if (key === "content") return token;
			return key === "details" && STRUCTURAL_MESSAGE_DETAILS.has(String(entry.customType)) ? value : undefined;
		default:
			return undefined;
	}
}

/**
 * `entry` as the session keeps it after loading it from line `index` of the index `token` names. `parentId` is the
 * previous entry's id string when they are equal (a chain's usual case), so it costs no string of its own.
 */
export function entrySkeleton<T extends FileEntry>(entry: T, token: string, index: number, parentId?: string): T {
	if (entry.type === "session" || !isObject(entry)) return entry;
	const skeleton: Json = { [SKELETON_PAGE_KEY]: token, [SKELETON_LINE_KEY]: index };
	for (const [key, value] of Object.entries(entry)) {
		if (key === "parentId" && value === parentId) skeleton[key] = parentId;
		else if (typeof value === "string") skeleton[key] = ENTRY_CONTENT.has(key) ? token : intern(key, value);
		else if (!isObject(value)) skeleton[key] = value;
		else {
			const kept = nestedStructure(entry, key, value, token);
			if (kept !== undefined) skeleton[key] = kept;
		}
	}
	return skeleton as T;
}

/**
 * What a whole-history read keeps of an entry until it reads its line (senpi#7746): its ids, type and timestamp.
 * A whole-history read fills every entry from its line, so it needs no other structure.
 */
export function historyStub<T extends FileEntry>(entry: T, token: string, index: number, parentId?: string): T {
	if (entry.type === "session") return entry;
	return {
		[SKELETON_PAGE_KEY]: token,
		[SKELETON_LINE_KEY]: index,
		type: intern("type", entry.type),
		id: entry.id,
		parentId: entry.parentId === parentId ? parentId : entry.parentId,
		timestamp: entry.timestamp,
	} as unknown as T;
}

/**
 * The entry a skeleton stands for: its line as the file holds it, with the skeleton's top-level scalars on top. Those
 * are the mirror's structure (a trim may have moved an entry's parent) and win; everything nested comes from the line.
 * `line` is the read's own parse of the line and becomes the entry.
 */
export function overlaySkeleton<T extends FileEntry>(skeleton: T, line: FileEntry, token: string): T {
	for (const [key, value] of Object.entries(skeleton)) {
		if (key !== SKELETON_PAGE_KEY && key !== SKELETON_LINE_KEY && value !== token && !isObject(value))
			Reflect.set(line, key, value);
	}
	return line as T;
}
