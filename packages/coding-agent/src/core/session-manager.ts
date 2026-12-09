import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	SystemMessage,
	TextContent,
	ThinkingSelection,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, normalizeProviderId } from "@earendil-works/pi-ai";
import { randomBytes, randomUUID } from "crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import { appendFile, type FileHandle, mkdir, open, readdir, rm } from "fs/promises";
import { basename, join, resolve } from "path";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { EventLoopSlicer, mapInSlices } from "./event-loop-slicer.ts";
import { refusedTurnIndexes } from "./policy-refusal-exchange.ts";
import { projectRetainedMessages } from "./extensions/builtin/compaction/retained-message-projection.ts";
import { resolveMovedPath } from "./extensions/builtin/moved-path-guard/resolve.ts";
import type { InputSource } from "./extensions/types.ts";
import { LIFECYCLE_ENTRY_TYPES } from "./lifecycle-bookkeeping.ts";
import { SessionFileCallKeys } from "./session-file-call-keys.ts";
import type { RecoveryCarrier } from "./session-recovery-identity.ts";
import type { ModelChangeOrigin, ModelChangeSource } from "./model-change-origin.ts";
import { sessionCwdMatcher } from "./moved-session-cwd.ts";
import {
	isSharedSessionStoreDir,
	listSharedStoreSessions,
	sharedSessionStoreDirs,
	sharedStoreSummaryDir,
} from "./shared-session-stores.ts";
import type { RepositoryIdentity } from "./repository-identity.ts";
import {
	ALL_SESSION_LIST_PUBLISH_INTERVAL,
	listSessionFilesInDir,
	listSessionsFromDir,
	type SessionListProgress,
	sortSessionInfos,
} from "./session-discovery.ts";
import {
	loadedPages,
	loadEntriesFromFile,
	loadEntriesFromFileAsync,
	parseSessionEntryLine,
	readForkSource,
	terminateFinalSessionLine,
} from "./session-entry-file.ts";
import { SessionBodyReader } from "./session-body-reader.ts";
import { findSessionBrief, type SessionBrief } from "./session-brief.ts";
import { EntryIdSet } from "./session-entry-id-set.ts";
import { isSkeleton, overlaySkeleton, skeletonLine } from "./session-entry-skeleton.ts";
import { SessionFilePages } from "./session-file-pages.ts";
import { SessionDisposedError } from "./session-read-errors.ts";
import { guardAsyncReads } from "./session-read-guard.ts";
import {
	BaseContentHash,
	captureAndCloseFileIdentity,
	captureFileIdentity,
	loadedContentFingerprints,
	loadedFileIdentities,
} from "./session-file-identity.ts";
import { archivedFlagOf } from "./session-archived.ts";
import { NOT_SETTLED, type SessionSettled, settledStateOf } from "./session-settled.ts";
import { replaceFileAtomically } from "./session-file-replace.ts";
import { type HistoryReducer, HistoryReductions, LoadFolds } from "./session-history-reduce.ts";
import type { SpawnedBy } from "./session-lifecycle-types.ts";
import { engineBuildIdentity } from "./engine-build-identity.ts";
import { compactUpdatesEnabled } from "./engine-socket-flag.ts";
import { planLoadedTail, retainedBeforeWindow } from "./session-loaded-tail.ts";
import {
	type FileIdentity,
	snapshotTranscript,
	TranscriptJournal,
	type TranscriptFlow,
	type TranscriptPersistence,
	type TranscriptTransition,
} from "./session-transcript-journal.ts";
import { branchFlow, compactionFlow, contextEditFlow, ownedFlowMessage } from "./session-transcript-flows.ts";
import { TranscriptFile } from "./session-transcript-file.ts";
import type { SessionOwnership } from "./session-move/ownership.ts";
import { SessionWriteGuard } from "./session-move/write-guard.ts";
import { type ResidentStoreStats, ResidentStringStore } from "./session-resident-store.ts";
import { OwnedAppend } from "./session-owned-append.ts";
import { SessionWriteFence } from "./session-write-fence.ts";
import {
	DurableSessionBinding,
	type DurableStoreBinding,
	type ProjectionWarning,
	storeKeyOf,
} from "./session-store/durable-binding.ts";
import type { StoredEntry } from "@earendil-works/pi-agent-core";
import {
	discardFailedFirstFlush,
	discardFailedFirstFlushAsync,
	type SessionRecovery,
	type SessionRecoveryCause,
	sessionRecoveryCause,
	truncateToLastCompleteLine,
} from "./session-write-recovery.ts";
import {
	hasOtherLiveSessionWriter,
	registerSessionWriter,
	reserveSessionWrite,
	unregisterSessionWriter,
} from "./session-write-reservation.ts";
import { isVirtualModel } from "./virtual-models.ts";

export type { SessionListProgress } from "./session-discovery.ts";
export { loadEntriesFromFile, loadEntriesFromFileAsync } from "./session-entry-file.ts";
export type { SessionRecovery, SessionRecoveryCause } from "./session-write-recovery.ts";
export {
	SessionDisposedError,
	SessionReadNotAwaitedError,
	SessionTranscriptUnreadableError,
} from "./session-read-errors.ts";

// Fork change: inlined UUIDv7 (upstream uses the `uuid` npm package). Keeps this
// package self-contained so consumers don't need a transitive `uuid` install.
function uuidv7(): string {
	const ts = BigInt(Date.now());
	const bytes = randomBytes(10);
	const hex = [
		((ts >> 40n) & 0xffn).toString(16).padStart(2, "0"),
		((ts >> 32n) & 0xffn).toString(16).padStart(2, "0"),
		((ts >> 24n) & 0xffn).toString(16).padStart(2, "0"),
		((ts >> 16n) & 0xffn).toString(16).padStart(2, "0"),
		((ts >> 8n) & 0xffn).toString(16).padStart(2, "0"),
		(ts & 0xffn).toString(16).padStart(2, "0"),
		(0x70 | (bytes[0]! & 0x0f)).toString(16).padStart(2, "0"),
		bytes[1]!.toString(16).padStart(2, "0"),
		(0x80 | (bytes[2]! & 0x3f)).toString(16).padStart(2, "0"),
		bytes[3]!.toString(16).padStart(2, "0"),
		...Array.from(bytes.slice(4), (b) => b.toString(16).padStart(2, "0")),
	].join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

import {
	type BashExecutionMessage,
	type ConfigurationUpdateMessage,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "./messages.ts";

/**
 * Whether `value` is plain JSON: null, booleans, finite numbers, strings, arrays of those, and objects
 * with a plain prototype. Object properties that are undefined are allowed (JSON omits them and reading
 * them gives undefined either way); an undefined array element is not (JSON turns it into null).
 */
function isPlainJson(value: unknown, depth = 0): boolean {
	if (depth > 64) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) {
		// A plain loop, not every(): every() skips holes in a sparse array, which JSON turns into null.
		for (let index = 0; index < value.length; index++) {
			const item = value[index];
			if (item === undefined || !isPlainJson(item, depth + 1)) return false;
		}
		return true;
	}
	if (typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	for (const item of Object.values(value)) {
		if (item !== undefined && !isPlainJson(item, depth + 1)) return false;
	}
	return true;
}

const contextMessageEntryIds = new WeakMap<object, string>();

/** Request-local field carried across context hooks; never persisted or sent to providers. */
export const SESSION_CONTEXT_ENTRY_ID = "__piSessionContextEntryId";

function withContextEntryId<T extends AgentMessage>(entryId: string, message: T): T {
	contextMessageEntryIds.set(message, entryId);
	return message;
}

/** Entry identity for a transient message projected from session history. */
export function getSessionContextEntryId(message: AgentMessage): string | undefined {
	return contextMessageEntryIds.get(message);
}

/**
 * Copy a message's context entry identity onto a derived message object. Context
 * pipeline stages that spread messages call this so checkpoint provenance (the
 * openai-remote replay boundary) survives both the cloned and the shared-transcript
 * context-hook paths. The derived object gets the id both in the WeakMap (matching
 * originals) and as the own enumerable property it would have carried via spread on
 * the clone path — the source is only read, never written (senpi#2525).
 */
export function inheritSessionContextEntryId<T extends AgentMessage>(derived: T, source: AgentMessage): T {
	const fromProperty = Object.getOwnPropertyDescriptor(source, SESSION_CONTEXT_ENTRY_ID)?.value;
	const entryId = getSessionContextEntryId(source) ?? (typeof fromProperty === "string" ? fromProperty : undefined);
	if (entryId === undefined) return derived;
	contextMessageEntryIds.set(derived, entryId);
	Object.assign(derived, { [SESSION_CONTEXT_ENTRY_ID]: entryId });
	return derived;
}

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** Some summed turn had no known price, so `cost` is a lower bound (senpi#3844). */
	costUnknown?: true;
	latestCacheHitRate: number | undefined;
}

function emptyUsageTotals(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, latestCacheHitRate: undefined };
}

export const CURRENT_SESSION_VERSION = 3;

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	/** Build that minted the header; absent in older files. */
	engineVersion?: string;
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
	/** Execution ancestry, unlike parentSession's transcript/fork provenance. */
	spawnedBy?: SpawnedBy;
}

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
	spawnedBy?: SpawnedBy;
	/** Trusted host construction intent, not inferred from a missing file. */
	persistence?: "none";
}

export interface SettlementEntryReceipt {
	readonly kind: "durable" | "memory";
	readonly manager: SessionManager;
	readonly sessionId: string;
	readonly parentId: string | null;
	readonly entryId: string;
	readonly order: number;
	readonly message: AssistantMessage | ToolResultMessage;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
	/**
	 * Where a user message came from: the `source` its `input` event reported. Stored on the entry, never on
	 * the message, so it stays in the session record and out of provider requests. Absent on every other
	 * entry and on user input that ran no `input` event (restored, moved or edited input): unknown origin.
	 */
	inputSource?: InputSource;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
	/** Explicit selector provenance. Omitted by legacy entries and SDK-defaulted fallbacks. */
	thinkingSelection?: ThinkingSelection;
	/** Source of a model switch or explicit thinking-level request, including RPC requests without an effectId. */
	triggerSource?: ModelChangeSource;
	triggerActor?: string;
	/** The RPC model or thinking-level effect that applied this value. */
	effectId?: string;
	/** Model the level applied to (senpi#3819); absent on older entries. Feeds the per-session per-model map. */
	provider?: string;
	modelId?: string;
}

export interface ConfigurationUpdateEntry extends SessionEntryBase {
	type: "configuration_update";
	reasoning: { effort: string };
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
	/** Transient fallback changes are excluded from restored session defaults. */
	reason?: "fallback" | "fallback-revert";
	/** The model active before a fallback window, retained for restart restoration. */
	originalProvider?: string;
	originalModelId?: string;
	/** What made the switch (senpi#2870); omitted by entries written before it was recorded. */
	source?: ModelChangeSource;
	/** Who issued it, where known: an extension path, an RPC client, the picker used. */
	actor?: string;
	/** The switch landed while a turn was streaming. */
	duringTurn?: boolean;
	/** The RPC `effectId` that asked for the switch, so a reopen can tell the receipt was applied. */
	effectId?: string;
}

/**
 * A model switch the session refused. Recorded because the refusal happens
 * before any `model_change` is appended, which left an attempted-and-rejected
 * switch indistinguishable from one the user never made (#1526).
 *
 * Durability follows the shared session-file contract, it is not special-cased:
 * `_persist` buffers every entry until the branch holds a user or assistant
 * message (#10000), so a refusal recorded before the session's first message
 * reaches the JSONL only when that message flushes the buffer. A session that
 * never gets one keeps the record in memory for its lifetime and never writes a file.
 */
export interface ModelChangeRejectedEntry extends SessionEntryBase {
	type: "model_change_rejected";
	provider: string;
	modelId: string;
	reason: "context-budget" | "auth";
	/**
	 * The guard's own explanation, including its remedy. Named `detail` rather
	 * than `message` so this entry stays structurally distinct from
	 * `SessionMessageEntry`, whose `message` is an object.
	 */
	detail: string;
	/** Budget numbers; present only for the context-budget reason. */
	contextWindow?: number;
	liveContextTokens?: number;
	requiredTokens?: number;
	shortfallTokens?: number;
	safetyMarginProfile?: string;
}

export interface UsageEntry extends SessionEntryBase {
	type: "usage";
	/** Arbitrary usage category, such as "cache_warm". */
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	/** Optional human-readable qualifier for usage notices. */
	note?: string;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, undefined/false if pi-generated (backward compatible) */
	fromHook?: boolean;
	/** Complete prompt and tool state at this compaction boundary. */
	systemMessage?: SystemMessage;
	/** The session's first user message, when it lies before the kept window (oh-my-openagent#9570). */
	firstUserMessage?: SessionBrief;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** Usage from the LLM call that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, false if pi-generated */
	fromHook?: boolean;
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
	/** Written at session start without user action; see `AppendEntryOptions.startupBookkeeping` (senpi#3263). */
	startupBookkeeping?: true;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Session metadata entry (e.g., user-defined display name). */
export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context.
 * The content is converted to a user message in buildSessionContext().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
}

/** Content that an append-only context edit may replace without changing message metadata. */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

/** Append-only change to one earlier entry's contribution to model context. */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** Null omits the target from model context. A value replaces only its content. */
	replacement: { content: ContextEditableContent } | null;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ConfigurationUpdateEntry
	| ModelChangeEntry
	| ModelChangeRejectedEntry
	| UsageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| ContextEditEntry
	| LabelEntry
	| SessionInfoEntry;

/** Raw file entry (includes header) */
export type FileEntry = SessionHeader | SessionEntry;

/**
 * The whole history of a trimmed mirror in its token-bearing form (senpi#3968): `entries` as `pages` indexed them, then
 * the mirror's entries from `length` on. Valid while the mirror is still `source`.
 */
type TokenHistory = {
	readonly source: FileEntry[];
	readonly length: number;
	readonly entries: SessionEntry[];
	readonly pages: SessionFilePages | undefined;
};

/** Options of every awaited body read (senpi#3968). */
export interface ReadOptions {
	/** Aborts the read: it rejects with the signal's reason and releases its file handle. */
	readonly signal?: AbortSignal;
}

/** Options of `SessionManager.entries()`. */
export interface EntriesOptions extends ReadOptions {
	/** A leaf id: the entries from the root to that leaf. Omitted: the whole history in append order. */
	readonly branch?: string;
}

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	thinkingSelection?: ThinkingSelection;
	configurationUpdate?: { effort: string };
	model: { provider: string; modelId: string } | null;
}

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	/** Latest repository identity the session recorded (see `repository-identity`). */
	repositoryIdentity?: RepositoryIdentity;
	/** Set on sessions of the current repository recorded at a path that no longer exists. */
	moved?: boolean;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getEntryCount"
	| "getUsageTotals"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "getFullBranch"
	| "buildContextEntries"
	| "buildSessionContext"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "entries"
	| "reduceHistory"
	| "getTree"
	| "getSessionName"
>;

function createSessionId(): string {
	return uuidv7();
}

const SESSION_FILE_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/;

/** The id a session file's name carries (`<timestamp>_<id>.jsonl`), when the name has that shape and the id is valid. */
export function sessionFileNameId(path: string): string | undefined {
	const id = SESSION_FILE_NAME.exec(basename(path))?.[1];
	if (id === undefined) return undefined;
	try {
		assertValidSessionId(id);
		return id;
	} catch {
		return undefined;
	}
}

function withFileNameId(path: string, options: NewSessionOptions | undefined): NewSessionOptions | undefined {
	if (options?.id !== undefined) return options;
	const id = sessionFileNameId(path);
	return id === undefined ? options : { ...options, id };
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const lines = content.trim().split("\n");

	for (const line of lines) {
		const entry = parseSessionEntryLine(line);
		if (entry) entries.push(entry);
	}

	return entries;
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	const visited = new Set<SessionEntry>();
	let current: SessionEntry | undefined = leaf;
	// A file with a reused id has a cycle in its parent chain; stop at the first revisit so the
	// session still opens instead of walking forever.
	while (current && !visited.has(current)) {
		visited.add(current);
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

function getSessionContextSettings(
	path: SessionEntry[],
): Pick<SessionContext, "thinkingLevel" | "thinkingSelection" | "configurationUpdate" | "model"> {
	let thinkingLevel = "off";
	let thinkingSelection: ThinkingSelection | undefined;
	let configurationUpdate: { effort: string } | undefined;
	let model: { provider: string; modelId: string } | null = null;
	// An explicit selection (a manual `model_change`, or the primary restored from a fallback
	// window) outranks the model id echoed by later assistant messages from the SAME provider:
	// the persisted message id is the wire id, which differs from the catalog id whenever the
	// catalog entry maps to an `upstreamModelId` (a `-fast` priority variant is the common case),
	// so trusting the echo would resume the base model and silently drop the tier. A message
	// from another provider still wins, since no `model_change` recorded that hop.
	let isModelSelectionExplicit = false;
	let isInFallbackWindow = false;
	// A fallback switch applies an ephemeral thinking level to the fallback model, so
	// the level recorded inside the window must not outlive it: restoring the primary
	// model with the fallback model's level would silently change the reasoning budget.
	// Mirrors the model restoration above, including the never-reverted (crashed) case.
	let preFallbackThinkingLevel = thinkingLevel;
	let preFallbackThinkingSelection = thinkingSelection;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
			thinkingSelection = entry.thinkingSelection;
		} else if (entry.type === "configuration_update") {
			configurationUpdate = { effort: entry.reasoning.effort };
		} else if (entry.type === "model_change") {
			if (entry.reason === "fallback") {
				if (!isInFallbackWindow) {
					preFallbackThinkingLevel = thinkingLevel;
					preFallbackThinkingSelection = thinkingSelection;
					if (entry.originalProvider && entry.originalModelId) {
						// Read boundary (senpi#1989): a session recorded by an earlier
						// version carries the legacy provider id, so normalize on read.
						// No rewrite is added here.
						model = { provider: normalizeProviderId(entry.originalProvider), modelId: entry.originalModelId };
						isModelSelectionExplicit = true;
					}
				}
				isInFallbackWindow = true;
			} else if (entry.reason === "fallback-revert") {
				if (isInFallbackWindow) {
					thinkingLevel = preFallbackThinkingLevel;
					thinkingSelection = preFallbackThinkingSelection;
				}
				isInFallbackWindow = false;
			} else {
				// A manual model switch abandons the window: the level the user set inside
				// it is a deliberate choice and carries over to the newly selected model.
				isInFallbackWindow = false;
				// Session files are parsed without validation, so an entry missing its provider or
				// model id must not become an authoritative selection; the fallback-original restore
				// above guards the same way, and a later assistant message still restores the model.
				if (entry.provider && entry.modelId) {
					model = { provider: normalizeProviderId(entry.provider), modelId: entry.modelId };
					isModelSelectionExplicit = true;
				}
			}
		} else if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			!isInFallbackWindow &&
			// A failed routing attempt names the virtual model; no model answered it.
			!isVirtualModel(entry.message)
		) {
			if (isModelSelectionExplicit && model?.provider === normalizeProviderId(entry.message.provider)) continue;
			model = { provider: normalizeProviderId(entry.message.provider), modelId: entry.message.model };
			isModelSelectionExplicit = false;
		}
	}

	// The process can exit inside a fallback window; the primary model is already
	// restored above, so its pre-fallback level has to be restored with it.
	if (isInFallbackWindow) {
		thinkingLevel = preFallbackThinkingLevel;
		thinkingSelection = preFallbackThinkingSelection;
	}

	return { thinkingLevel, thinkingSelection, configurationUpdate, model };
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [withContextEntryId(entry.id, { ...message, content: [] })];
		}
		return [withContextEntryId(entry.id, message)];
	}
	if (entry.type === "configuration_update") {
		return [
			withContextEntryId(entry.id, {
				role: "configurationUpdate",
				content: [],
				effort: entry.reasoning.effort,
				timestamp: new Date(entry.timestamp).getTime(),
			} satisfies ConfigurationUpdateMessage),
		];
	}
	if (entry.type === "custom_message") {
		return [
			withContextEntryId(
				entry.id,
				createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp),
			),
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [withContextEntryId(entry.id, createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp))];
	}
	if (entry.type === "compaction") {
		const summary = withContextEntryId(
			entry.id,
			createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, entry.details),
		);
		return [
			...(entry.systemMessage ? [withContextEntryId(entry.id, entry.systemMessage)] : []),
			...(entry.firstUserMessage ? [withContextEntryId(entry.id, entry.firstUserMessage.message)] : []),
			summary,
		];
	}
	return [];
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return contextEntriesOfPath(buildSessionPath(entries, leafId, byId));
}

function contextEntriesOfPath(path: SessionEntry[]): SessionEntry[] {
	let compaction: CompactionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	if (!compaction) {
		return path;
	}

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) {
		return path;
	}

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i];
		// The latest summary supersedes every older compaction summary. Older
		// entries selected by firstKeptEntryId remain verbatim, but nesting a
		// prior summary here would double-count it in the model context.
		if (entry.type === "compaction") continue;
		if (entry.id === compaction.firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	contextEntries.push(...path.slice(compactionIdx + 1));
	return contextEntries;
}

function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		// The edited copy keeps the entry identity of the message it replaces.
		return withContextEntryId(entry.id, { ...message, content } as AgentMessage);
	});
}

/** One pass over the path: the projection plus the fork's full context settings. */
function projectSession(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	knownPath?: SessionEntry[],
): { projection: SessionProjection; settings: ReturnType<typeof getSessionContextSettings> } {
	const path = knownPath ?? buildSessionPath(entries, leafId, byId);
	const settings = getSessionContextSettings(path);
	const contextEntries = contextEntriesOfPath(path);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const projectedEntries = contextEntries.map(
		(sourceEntry, index): ProjectedSessionEntry => ({
			sourceEntry,
			// buildContextEntries() may retain an older compaction entry because its
			// raw ID lies inside the newest retained range. Only the newest compaction
			// at index zero contributes a checkpoint and summary.
			messages:
				sourceEntry.type === "compaction" && index > 0
					? []
					: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
		}),
	);
	const recoveryIndex = path.findLastIndex(
		(entry) =>
			entry.type === "compaction" &&
			entry.details !== null &&
			typeof entry.details === "object" &&
			"retainedMessagePolicy" in entry.details &&
			entry.details.retainedMessagePolicy === "omit-unsafe-v1",
	);
	if (recoveryIndex >= 0) {
		// Only entries retained by this checkpoint are repaired. Later messages
		// retain their normal semantics, and the source transcript is never edited.
		const retainedIds = new Set(path.slice(0, recoveryIndex).map((entry) => entry.id));
		const retained = projectedEntries.filter((entry) => retainedIds.has(entry.sourceEntry.id));
		const repaired = projectRetainedMessages(retained.flatMap((entry) => entry.messages));
		let index = 0;
		for (const entry of retained) {
			entry.messages = entry.messages.map(() => withContextEntryId(entry.sourceEntry.id, repaired[index++]));
		}
	}
	// A policy-refused turn never reaches the model again, also in sessions recorded before it was marked (senpi#7989).
	const refused = refusedTurnIndexes(projectedEntries.flatMap((entry) => entry.messages));
	if (refused.size > 0) {
		let messageIndex = 0;
		for (const entry of projectedEntries) {
			const firstIndex = messageIndex;
			messageIndex += entry.messages.length;
			entry.messages = entry.messages.filter((_, offset) => !refused.has(firstIndex + offset));
		}
	}
	return {
		projection: {
			entries: projectedEntries,
			messages: projectedEntries.flatMap((entry) => entry.messages),
			thinkingLevel: settings.thinkingLevel,
			model: settings.model,
		},
		settings,
	};
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	return projectSession(entries, leafId, byId).projection;
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction, branch summaries and context edits along the path: the messages are the
 * canonical session projection's.
 */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { projection, settings } = projectSession(entries, leafId, byId);
	const { thinkingLevel, thinkingSelection, model, configurationUpdate } = settings;
	return { messages: projection.messages, thinkingLevel, thinkingSelection, model, configurationUpdate };
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.senpi/agent/sessions/.
 */
export function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

interface OpenHeaderDiscovery {
	header: SessionHeader | null;
	/** The bounded header scan gave up: only a full load can find the header. */
	needsFullLoad: boolean;
}

function discoverOpenHeader(resolvedPath: string, cwdOverride: string | undefined): OpenHeaderDiscovery {
	if (cwdOverride !== undefined || !existsSync(resolvedPath)) return { header: null, needsFullLoad: false };
	try {
		return { header: readSessionHeader(resolvedPath), needsFullLoad: false };
	} catch (error) {
		if (!(error instanceof SessionHeaderScanLimitError)) throw error;
		return { header: null, needsFullLoad: true };
	}
}

function headerOf(entries: FileEntry[] | undefined): SessionHeader | null {
	const firstEntry = entries?.[0];
	return firstEntry?.type === "session" ? firstEntry : null;
}

function openLocation(
	resolvedPath: string,
	sessionDir: string | undefined,
	cwdOverride: string | undefined,
	header: SessionHeader | null,
): { cwd: string; dir: string } {
	// The header keeps the cwd it was recorded with; a folder the OmO desktop moved opens where it lives now,
	// and the file is never rewritten (senpi#2990).
	const headerCwd = header ? getSessionHeaderCwd(header) : undefined;
	const cwd = cwdOverride ?? (headerCwd ? resolveMovedPath(headerCwd) : headerCwd) ?? process.cwd();
	// If no sessionDir provided, derive from file's parent directory
	const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
	return { cwd, dir };
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const matchesCwd = cwd ? sessionCwdMatcher(resolvePath(cwd)) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!matchesCwd || matchesCwd(getSessionHeaderCwd(header)))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
let sessionEntryLoader = loadEntriesFromFileAsync;

const DEFERRED_FILE_LOAD = Symbol("deferred-session-file-load");

/** Every load of an opened session keeps entry content on disk, read back by line (senpi#3968, senpi#7775). */
function pagerFor(
	sessionFile: string,
	options?: ConstructorParameters<typeof SessionFilePages>[2],
): SessionFilePages {
	return new SessionFilePages(sessionFile, CURRENT_SESSION_VERSION, options);
}

/** Test seam for observing full-history reloads from disk without mocking ESM filesystem exports. */
export function setSessionEntryLoaderForTesting(loader: typeof loadEntriesFromFileAsync): () => void {
	const previous = sessionEntryLoader;
	sessionEntryLoader = loader;
	return () => {
		sessionEntryLoader = previous;
	};
}

/** Setup entries: a file this process created that holds only these is disposable (senpi#3263). */
const SETUP_ENTRY_TYPES: ReadonlySet<FileEntry["type"]> = new Set([
	"session",
	"model_change",
	"model_change_rejected",
	"thinking_level_change",
	"configuration_update",
	"label",
]);

/** A `custom` entry is disposable when its writer marked it as startup bookkeeping (senpi#3263) or it is lifecycle bookkeeping. */
function isDisposableEntry(entry: FileEntry): boolean {
	// Even a session with no conversation may have acknowledged a peer's first delivery.
	if (
		entry.type === "custom" && entry.customType === "work-custody" &&
		typeof entry.data === "object" && entry.data !== null && "external" in entry.data
	) return false;
	if (entry.type === "custom") return entry.startupBookkeeping === true || LIFECYCLE_ENTRY_TYPES.has(entry.customType);
	return SETUP_ENTRY_TYPES.has(entry.type);
}

/** A user or assistant message: the first one makes a new session worth a file (#10000). */
function isConversationEntry(entry: FileEntry): boolean {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

export class SessionManager {
	private explicitMemory = false;
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	/** Set by `adoptHomeSessionDir` when the open session lives in another app's store. */
	private homeSessionDir: string | undefined;
	private cwd: string;
	private persist: boolean;
	private readonly writeGuard = new SessionWriteGuard();
	private readonly writeFence = new SessionWriteFence();
	// S20b: set by bindDurableStore; every write then commits to the store before its JSONL projection.
	private durable: DurableSessionBinding | undefined;
	private bindPending = false;
	private bindRaced = false;
	private readonly projectionWarningListeners = new Set<(warning: ProjectionWarning) => void>();
	private flushed: boolean = false;
	private headerWrite: Promise<void> | undefined;
	private readonly rejectedSettlementMirrors = new WeakMap<FileEntry[], { readonly cause: unknown }>();
	// The file persistHeaderNow() created in this process; only it may be discarded on close (senpi#3263).
	private ownedHeaderFile: string | undefined;
	// Set when an append to the flushed file failed and may have left a partial last line.
	private tailMayBeTorn = false;
	/** Why the tail may be torn, for the notice the person gets when it is set aside. */
	private tornTailCause: SessionRecoveryCause = "unknown";
	private readonly pendingRecoveries: SessionRecovery[] = [];
	private recoveryListener: ((recovery: SessionRecovery) => void) | undefined;
	private fileEntries: FileEntry[] = [];
	// Why the last first flush that adopted another manager's header did not land (senpi#3904).
	private adoptionFailure: unknown;
	// Runtime-only identity tracking lets AgentSession compare messages to a
	// compaction boundary by append order rather than provider timestamps.
	// Materialized persisted messages are bound as they are read; only pending
	// messages that have not reached a session entry use AgentSession's fallback.
	private entryOrdersById: Map<string, number> = new Map();
	// The mirror's entries by id, read through their append positions: one table serves both (senpi#7775).
	private readonly byId = {
		get: (id: string): SessionEntry | undefined => {
			const order = this.entryOrdersById.get(id);
			const entry = order === undefined ? undefined : this.fileEntries[order];
			return entry === undefined || entry.type === "session" ? undefined : entry;
		},
		has: (id: string): boolean => this.entryOrdersById.has(id),
		values: (): SessionEntry[] => [...this.entryOrdersById.keys()].flatMap((id) => this.byId.get(id) ?? []),
	};
	private messageEntryPositions = new WeakMap<AgentMessage, { entryId: string; order: number }>();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	// The persisted base of the last load or rewrite, and how many history entries it holds (R3.C1.1).
	private readonly transcriptFile = new TranscriptFile();
	private transcriptJournal: TranscriptJournal | undefined;
	private transcriptBytes = new WeakMap<FileEntry, string>();
	private readonly capturesTranscriptBase = compactUpdatesEnabled();
	private residentStore = new ResidentStringStore();
	// The opened file's line index (senpi#3968, senpi#7775): the loaded entries' skeletons name it.
	private pages: SessionFilePages | undefined;
	// Aborted by dispose(): every read and stream pending then rejects with SessionDisposedError and closes its handle.
	// dispose() then arms a new one, so a manager its runtime keeps (an in-memory fork) answers later reads.
	private disposal = new AbortController();
	private readonly liveReaders = new Set<SessionBodyReader>();
	private readonly callKeys = new SessionFileCallKeys();
	private mirrorTrimmed = false;
	// Set while a navigation to an entry outside the mirror reloads the whole file into it.
	private loadingFullMirror = false;
	/**
	 * Ids of entries a compaction trimmed from the resident mirror. They are still in the session file,
	 * so a new entry must not reuse one: a reused id turns the file's parent chain into a cycle and the
	 * next resume never finishes opening the session.
	 */
	private readonly trimmedIds = new EntryIdSet();
	private readonly idsInUse = { has: (id: string): boolean => this.byId.has(id) || this.trimmedIds.has(id) };
	// Counts loaded/appended entries, including those removed from the resident mirror.
	private fullEntryCount = 0;
	// Bumped whenever the history is replaced (not on append or mirror trim); keys `reduceHistory`'s memo.
	private historyGeneration = 0;
	// The mirror's last `fullEntryCount - verbatimFromCount` entries are the history's own tail, in order; a trim
	// leaves entries before them only on disk.
	private verbatimFromCount = 0;
	private readonly historyReductions = new HistoryReductions({
		generation: () => this.historyGeneration,
		count: () => this.fullEntryCount,
		appendedSince: (count) => this._appendedSince(count),
		readAll: (count, signal) => this._streamEntries(this._historySnapshot(undefined, count, false), signal),
	});
	// The mirror's entries without its header, token-bearing; rebuilt after a mutation.
	private compactEntriesCache: { mutation: number; entries: SessionEntry[] } | null = null;
	// The whole history of a trimmed mirror, token-bearing (senpi#3968): what a trimming load parsed, or the last reload
	// of the file. Full-history reads extend it with the mirror's tail instead of parsing the file again; it holds no body
	// of a paged file and goes when the session settles idle.
	private pagedHistory: TokenHistory | null = null;
	// Monotonic counter bumped by every mutator; the token-bearing entry list is keyed on it.
	private mutationCount = 0;
	private sessionNameCache: string | undefined = undefined;
	// The newest `session_archived` entry naming this session (senpi#6677), kept like the usage totals: a trimmed
	// mirror cannot recompute it, so `_buildIndex` leaves it alone while the mirror is trimmed.
	private archivedCache = false;
	// The newest `session_settled` entry naming this session (the Done flag), kept exactly like `archivedCache`.
	private settledCache: SessionSettled = NOT_SETTLED;
	// Running usage totals over ALL entries (not branch-scoped), maintained
	// incrementally on assistant-message append and rebuilt from scratch in
	// _buildIndex()/newSession. Usage fields are numeric and unaffected by
	// string externalization, so the resident form can be read directly.
	private usageTotals: UsageTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		latestCacheHitRate: undefined,
	};

	private constructor(
		cwd: string,
		sessionDir: string,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: NewSessionOptions,
		preloadedFileEntries?: FileEntry[] | typeof DEFERRED_FILE_LOAD,
	) {
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.persist = persist;
		// A persisted manager owns its session file for as long as it lives; the shared
		// RPC host reads this registry to release grants no writer holds anymore.
		if (persist) registerSessionWriter(this);
		if (persist && this.sessionDir && !existsSync(this.sessionDir)) {
			mkdirSync(this.sessionDir, { recursive: true });
		}
		// Lazily resolved: the session id only exists once the header loads or
		// newSession() runs. Unpersisted sessions disable eviction entirely —
		// dropping strings with no backing would lose them.
		this.residentStore.configure({
			blobsDir: () =>
				this.persist && this.sessionId ? join(this.sessionDir, "resident-blobs", this.sessionId) : undefined,
		});

		if (sessionFile) {
			// `openAsync` loads the file itself, in slices, once construction returns.
			if (preloadedFileEntries !== DEFERRED_FILE_LOAD)
				this._setSessionFile(sessionFile, preloadedFileEntries, newSessionOptions);
		} else if (preloadedFileEntries !== DEFERRED_FILE_LOAD && preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/**
	 * Reload session entries from the session file on disk.
	 */
	reloadFromDisk(): void {
		if (!this.sessionFile || !existsSync(this.sessionFile)) return;

		// A live session file can be observed between truncate and rewrite. Treat
		// that window (and an invalid replacement) as unavailable rather than
		// routing it through the create/recover path in _setSessionFile().
		const fileEntries = loadEntriesFromFile(
			this.sessionFile,
			this.capturesTranscriptBase,
			pagerFor(this.sessionFile),
		);
		if (fileEntries.length === 0) {
			if (statSync(this.sessionFile).size === 0) return;
			throw new Error(`Session file is not a valid ${APP_NAME} session: ${this.sessionFile}`);
		}
		this._setSessionFile(this.sessionFile, fileEntries);
		this._journalReplace();
	}

	/** Brings `id` back into the mirror by reloading the whole file when the mirror does not hold it. */
	private _loadFullMirrorFor(id: string): void {
		if (this.byId.has(id) || !this.sessionFile) return;
		this.loadingFullMirror = true;
		try {
			this.reloadFromDisk();
		} finally {
			this.loadingFullMirror = false;
		}
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this._setSessionFile(sessionFile);
		this._journalReplace();
	}

	private _setSessionFile(
		sessionFile: string,
		preloadedFileEntries?: FileEntry[],
		newSessionOptions?: NewSessionOptions,
	): void {
		const existingFile = this._beginSessionFile(sessionFile, newSessionOptions);
		if (existingFile === undefined) return;
		const entries =
			preloadedFileEntries ??
			loadEntriesFromFile(existingFile, this.capturesTranscriptBase, pagerFor(existingFile));
		this._captureTranscriptBase(loadedFileIdentities.get(entries), entries);
		if (!this._adoptFileEntries(existingFile, entries, newSessionOptions)) return;
		this._adoptPages(entries);
		const loadedHistory = this._retainLoadedTail();
		this.fileEntries = this.fileEntries.map((entry) => this._resident(entry));
		this._completeFileLoad(loadedHistory);
	}

	/** A loaded entry as the mirror keeps it: a skeleton holds no content to externalize, and stays the same object. */
	private _resident<T extends FileEntry>(entry: T): T {
		return isSkeleton(entry) ? entry : this.residentStore.externalize(entry);
	}

	/** The loaded entries' line tokens name this index; the store reports it in its stats. */
	private _adoptPages(entries: readonly FileEntry[]): void {
		const pages = loadedPages.get(entries);
		this.pages = pages instanceof SessionFilePages ? pages : undefined;
		this.residentStore.adoptPages(pages);
	}

	/**
	 * `_setSessionFile` for a host that shares its event loop: the same steps, with the
	 * transcript-sized parse and externalize run in slices that yield (senpi#3518).
	 */
	private async _setSessionFileAsync(
		sessionFile: string,
		preloadedFileEntries: FileEntry[] | undefined,
		newSessionOptions: NewSessionOptions | undefined,
		slicer: EventLoopSlicer,
	): Promise<void> {
		const existingFile = this._beginSessionFile(sessionFile, newSessionOptions);
		if (existingFile === undefined) return;
		const entries =
			preloadedFileEntries ??
			(await loadEntriesFromFileAsync(existingFile, slicer, this.capturesTranscriptBase, pagerFor(existingFile)));
		this._captureTranscriptBase(loadedFileIdentities.get(entries), entries);
		if (!this._adoptFileEntries(existingFile, entries, newSessionOptions)) return;
		this._adoptPages(entries);
		const loadedHistory = this._retainLoadedTail();
		this.fileEntries = await mapInSlices(this.fileEntries, (entry) => this._resident(entry), slicer);
		this._completeFileLoad(loadedHistory);
		await this.transcriptFile.ready;
	}

	/** Points this manager at `sessionFile`; the path when it exists, undefined when a new session was started there. */
	private _beginSessionFile(sessionFile: string, newSessionOptions?: NewSessionOptions): string | undefined {
		const resolvedFile = resolvePath(sessionFile);
		// A reload of the bound file keeps its binding; any other file ends it.
		if (this.sessionFile !== resolvedFile) this.durable = undefined;
		if (this.persist) {
			reserveSessionWrite(resolvedFile);
			this.writeFence.opened(resolvedFile);
		}
		const recoveryCause = this.sessionFile === resolvedFile && this.tailMayBeTorn ? this.tornTailCause : "unknown";
		this.tailMayBeTorn = false;
		this.tornTailCause = "unknown";
		this.sessionFile = resolvedFile;
		this.transcriptFile.reset();
		this.mirrorTrimmed = false;
		this.trimmedIds.clear();
		this.residentStore.clear();
		this.callKeys.clear();
		if (existsSync(resolvedFile)) {
			// This process opens the session for append; a final line torn by an interrupted write is set aside now
			// (senpi#4295: every open path, `-c` included), never from read-only loadEntriesFromFile callers.
			if (this.persist) this._settleFinalLine(resolvedFile, recoveryCause);
			return resolvedFile;
		}
		// Same here: the explicit path from --session stays the only granted one.
		// The file does not exist yet, so this open CREATES the session: a caller-supplied
		// id is the session's identity from here on. An EXISTING file never reaches this
		// branch, which is why a supplied id can never overwrite a header id.
		const created = withFileNameId(resolvedFile, newSessionOptions);
		this._resetToNewSession(created);
		// A host-minted id is referenced by nothing yet, so its file may wait for the first
		// assistant message. A CALLER-chosen id (or the id the file name carries) is already held in the caller's own records:
		// the file has to answer to it now, or a reopen before the first reply would mint a
		// different identity and the caller's record would point at nothing (#2010).
		if (created?.id !== undefined) {
			this._rewriteFile();
			this.flushed = true;
		}
		return undefined;
	}

	/** Takes the loaded entries as this session's history; false when an empty file was initialized instead. */
	private _adoptFileEntries(
		sessionFile: string,
		entries: FileEntry[],
		newSessionOptions?: NewSessionOptions,
	): boolean {
		// If file was empty, initialize it with a valid session header. If it was
		// non-empty but did not parse as a pi session, fail without modifying it.
		if (entries.length === 0) {
			if (statSync(sessionFile).size > 0) {
				throw new Error(`Session file is not a valid ${APP_NAME} session: ${sessionFile}`);
			}
			// The explicit path is already granted above and keeps being written here:
			// allocating a second path would take a grant no writer ever uses.
			// An empty file carries no identity yet, so a caller-supplied id still applies.
			this._resetToNewSession(withFileNameId(sessionFile, newSessionOptions));
			this._rewriteFile();
			this.flushed = true;
			return false;
		}

		// A file-backed load keeps the reader contract: an entry set without a header
		// adopts a fresh id in memory instead of creating a replacement session file
		// (which `_loadEntries`' header-less branch would do for ingested entries).
		this.fileEntries = entries;
		this.callKeys.adopt(entries);

		const header = this.fileEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		this.sessionId = header?.id ?? createSessionId();
		// Blobs left under this id by a process that is gone are a disposable cache:
		// the JSONL is the authority for every entry and this store rewrites what it
		// evicts, so clearing them bounds the directory to one process lifetime.
		this._releaseBlobsDirUnlessShared();

		if (migrateToCurrentVersion(this.fileEntries) && this.writeGuard.isWritable(this.fileEntries)) {
			this._rewriteFile();
		}
		return true;
	}

	/** Indexes the externalized entries; the file is the session's flushed authority from here on. */
	private _completeFileLoad(loadedHistory: SessionEntry[] | undefined): void {
		this._buildIndex();
		// Bringing an entry back into the mirror reloads the same history: folds over it stay valid.
		if (!this.loadingFullMirror) this.historyGeneration++;
		// A load that paged nothing (a file below the current version, migrated in memory) keeps the history it parsed for
		// the full-history readers of a trimmed mirror, so a reread cannot mint other ids. A paged load keeps none
		// (senpi#7775): those readers read the history from the file.
		this.pagedHistory =
			loadedHistory === undefined
				? null
				: { source: this.fileEntries, length: this.fileEntries.length, entries: loadedHistory, pages: this.pages };
		this._seedLoadFolds(loadedHistory);
		this.mutationCount++;
		this.flushed = true;
		this.ownedHeaderFile = undefined;
	}

	/**
	 * Hands the synchronous folds this load computed to the reductions (senpi#3968). A paged load folded each entry with its
	 * bodies as it was read; a load that paged nothing holds its bodies, so a trimmed one is folded from what it parsed and
	 * an untrimmed one is folded from the mirror on its first peek.
	 */
	private _seedLoadFolds(loadedHistory: SessionEntry[] | undefined): void {
		const generation = this.historyGeneration;
		const count = this.fullEntryCount;
		if (this.pages?.paging) {
			this.pages.folds?.seed(this.historyReductions, generation, count);
			return;
		}
		if (loadedHistory === undefined) return;
		const folds = new LoadFolds();
		for (const entry of loadedHistory) folds.add(entry);
		folds.seed(this.historyReductions, generation, count);
	}

	newSession(options?: NewSessionOptions): string | undefined {
		this.durable = undefined;
		const timestamp = this._resetToNewSession(options);
		this.ownedHeaderFile = undefined;
		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			const path = join(this.moveToHomeSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
			reserveSessionWrite(path);
			this.sessionFile = path;
		}
		this._journalReplace();
		return this.sessionFile;
	}

	/** Resets every in-memory field onto a fresh header. Allocates no session path. */
	private _resetToNewSession(options?: NewSessionOptions): string {
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		// Capture the previous backing before the id changes: the blobsDir
		// provider resolves against the new id after this assignment, so clear()
		// below would otherwise leak the old session's blob directory on disk.
		const previousBlobsDir = this.residentStore.resolvedBlobsDir();
		this.sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			engineVersion: engineBuildIdentity().text,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
			...(options?.spawnedBy ? { spawnedBy: options.spawnedBy } : {}),
		};
		this.fileEntries = [header];
		this.callKeys.clear();
		this.transcriptFile.reset();
		this.transcriptBytes = new WeakMap();
		this.historyGeneration++;
		this.verbatimFromCount = 0;
		this.mirrorTrimmed = false;
		this.trimmedIds.clear();
		this.fullEntryCount = 0;
		this.residentStore.clear();
		if (previousBlobsDir) {
			this._removeBlobsDir(previousBlobsDir);
		}
		this.entryOrdersById.clear();
		this.messageEntryPositions = new WeakMap();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.sessionNameCache = undefined;
		this.archivedCache = false;
		this.settledCache = NOT_SETTLED;
		this.usageTotals = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			latestCacheHitRate: undefined,
		};
		this.mutationCount++;
		this.flushed = false;
		return timestamp;
	}

	private _loadEntries(entries: FileEntry[], options?: NewSessionOptions): void {
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		// Ingested entries load like a file's: their persisted call keys go to the side table (RULING-127 (c)).
		if (header) {
			this.fileEntries = entries;
			this.callKeys.adopt(entries);
			this.sessionId = header.id;

			if (migrateToCurrentVersion(this.fileEntries)) {
				this._rewriteFile();
			}
		} else {
			this.newSession(options);
			this.callKeys.adopt(entries);
			this.fileEntries = this.fileEntries.concat(entries);
		}

		// Ingested entries join the same resident-string store as file-loaded ones, so large
		// payloads stay out-of-line and every reader materializes through the one path.
		this.fileEntries = this.fileEntries.map((entry) => this.residentStore.externalize(entry));
		this._buildIndex();
		this.historyGeneration++;
		this.mutationCount++;
	}

	/**
	 * Keeps only the latest compaction's window of a just-loaded file resident (senpi#3519). The
	 * full-history count and usage totals are taken from the whole file first: a trimmed mirror
	 * cannot recompute them, so `_buildIndex` leaves them alone while the mirror is trimmed. Returns the
	 * full history of a file it trimmed that paged nothing, undefined otherwise.
	 */
	private _retainLoadedTail(): SessionEntry[] | undefined {
		if (!this.persist || this.loadingFullMirror) return undefined;
		const tail = planLoadedTail(this.fileEntries);
		if (tail === undefined) return undefined;
		const history = this.fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
		this.usageTotals = emptyUsageTotals();
		this.fullEntryCount = history.length;
		this.archivedCache = false;
		this.settledCache = NOT_SETTLED;
		for (const entry of history) {
			this._accumulateUsage(entry);
			this._noteSessionFlags(entry);
		}
		this.trimmedIds.addAll(tail.trimmedIds);
		this.callKeys.forget(tail.trimmedIds);
		this.mirrorTrimmed = true;
		this.fileEntries = tail.retained;
		this.verbatimFromCount = history.length - tail.windowLength;
		// Entries outside the window are read only through a whole-history read, which reads them from the file.
		return this.pages?.paging ? undefined : history;
	}

	private _buildIndex(): void {
		if (!this.mirrorTrimmed) this.verbatimFromCount = 0;
		this.entryOrdersById.clear();
		this.messageEntryPositions = new WeakMap();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.sessionNameCache = undefined;
		// A trimmed mirror cannot replace the full-history totals, like the count below.
		if (!this.mirrorTrimmed) {
			this.usageTotals = emptyUsageTotals();
			this.archivedCache = false;
			this.settledCache = NOT_SETTLED;
		}
		let fullEntryCount = 0;
		for (const [order, entry] of this.fileEntries.entries()) {
			if (entry.type === "session") continue;
			fullEntryCount++;
			this.entryOrdersById.set(entry.id, order);
			this.leafId = entry.id;
			if (!this.mirrorTrimmed) {
				this._accumulateUsage(entry);
				this._noteSessionFlags(entry);
			}
			if (entry.type === "session_info") {
				// Empty names explicitly clear the session title.
				this.sessionNameCache = entry.name?.trim() || undefined;
			}
			if (entry.type === "label") {
				if (entry.label) {
					this.labelsById.set(entry.targetId, entry.label);
					this.labelTimestampsById.set(entry.targetId, entry.timestamp);
				} else {
					this.labelsById.delete(entry.targetId);
					this.labelTimestampsById.delete(entry.targetId);
				}
			}
		}
		// A trimmed mirror cannot replace the full-history count.
		if (!this.mirrorTrimmed) {
			this.fullEntryCount = fullEntryCount;
		}
	}

	private _rewriteFile(): void {
		if (!this.persist || !this.sessionFile) return;
		this._assertSettlementMirrorWritable();
		this.writeGuard.assertRewritable(this.fileEntries, this.sessionFile);
		this.writeFence.assertOwned(this.sessionFile);
		reserveSessionWrite(this.sessionFile);
		const durable = this.durable;
		if (this.bindPending) this.bindRaced = true;
		if (durable) {
			durable.commitRewrite(this._headerLine(), this._storedEntries(this.fileEntries));
			if (durable.projectionStale()) {
				durable.scheduleRepair(this.sessionFile);
				return;
			}
		}
		try {
			replaceFileAtomically(
				this.sessionFile,
				this._serializedFileEntries(),
				this.capturesTranscriptBase ? (identity) => this._captureTranscriptBase(identity, this.fileEntries) : undefined,
			);
		} catch (error) {
			if (!durable) throw error;
			durable.projectionFailed(this.sessionFile, error);
			return;
		}
		durable?.recordWhole(this.sessionFile);
	}

	/** Wire the owning reader/writer's capture; until it lands snapshots use the bounded accepted tail. */
	private _captureTranscriptBase(
		identity: Promise<FileIdentity | undefined> | undefined,
		entries?: readonly FileEntry[],
	): void {
		if (!identity) return;
		this.transcriptFile.capture(identity, entries, () => {
			const persistence = this._transcriptPersistence();
			if (persistence) {
				this.transcriptJournal?.record({ kind: "persisted", persistence });
				if (entries) this._journalReplace();
			} else if (this.transcriptFile.unavailable)
				this.transcriptJournal?.record({ kind: "unavailable", reason: this.transcriptFile.unavailable });
			this.transcriptBytes = new WeakMap();
		});
	}

	/** Starts journaling committed transcript changes and returns the whole transcript they follow (R3.C1.1). */
	beginTranscriptJournal(): TranscriptTransition[] {
		this.transcriptJournal = new TranscriptJournal();
		return this._transcriptSnapshot();
	}

	/** The transcript changes committed since the journal began or was last drained. */
	drainTranscript(): TranscriptTransition[] {
		return this.transcriptJournal?.drain() ?? [];
	}

	private _journalReplace(): void {
		this.transcriptJournal?.record(...this._transcriptSnapshot());
	}

	private _transcriptSnapshot(): TranscriptTransition[] {
		const { base, history, unavailable } = this.transcriptFile;
		if (unavailable) return [{ kind: "unavailable", reason: unavailable }];
		const unpersisted = base ? this.fullEntryCount - history : this.fileEntries.length;
		const resident = base ? this.fileEntries.length - 1 : this.mirrorTrimmed ? -1 : this.fileEntries.length;
		const tail = unpersisted <= resident ? this.fileEntries.slice(this.fileEntries.length - unpersisted) : undefined;
		return snapshotTranscript({
			base,
			// A loaded entry's bytes are in the file, not in memory (senpi#7775): without a base the tail is not owned here,
			// as for a trimmed mirror, and the base's capture publishes the transcript once it lands.
			unpersisted: tail?.some(isSkeleton) ? undefined : tail,
			leafId: this.leafId,
			own: (entry) => this._transcriptEntryBytes(entry),
			persistence: this._transcriptPersistence(),
		});
	}

	private _transcriptPersistence(): TranscriptPersistence | undefined {
		if (!this.flushed || !this.transcriptFile.identity) return undefined;
		return {
			fileIdentity: this.transcriptFile.identity,
			count: this.fullEntryCount + 1,
		};
	}

	/** Pending journal values are the writer's bytes too, not a second serialization of the same entry. */
	private _transcriptEntryBytes(entry: FileEntry): string {
		const cached = this.transcriptBytes.get(entry);
		if (cached !== undefined) return cached;
		const bytes = JSON.stringify(this.callKeys.decorate(this.residentStore.materialize(entry)));
		if (
			this.persist &&
			this.capturesTranscriptBase &&
			!this.transcriptFile.unavailable &&
			(!this.flushed || !this.transcriptFile.identity)
		)
			this.transcriptBytes.set(entry, bytes);
		return bytes;
	}

	private *_serializedFileEntries(): Generator<string> {
		const content = this.capturesTranscriptBase ? new BaseContentHash() : undefined;
		for (const entry of this._hydrate(this.fileEntries)) {
			const bytes = this._transcriptEntryBytes(entry);
			if (this.capturesTranscriptBase && !this.transcriptFile.unavailable) this.transcriptBytes.set(entry, bytes);
			content?.line(bytes);
			yield `${bytes}\n`;
		}
		if (content) loadedContentFingerprints.set(this.fileEntries, content.digest());
	}

	isPersisted(): boolean {
		return this.persist;
	}

	hasExplicitMemoryPolicy(): boolean {
		return this.explicitMemory;
	}

	settlementBackend(): SettlementEntryReceipt["kind"] {
		this._assertSettlementMirrorWritable();
		if (this.explicitMemory && !this.persist && !this.sessionFile) return "memory";
		if (!this.explicitMemory && this.persist && this.sessionFile && !this.bindPending) return "durable";
		throw new Error("Mistral settlement has no authorized session storage binding");
	}

	private _assertSettlementMirrorWritable(): void {
		const failure = this.rejectedSettlementMirrors.get(this.fileEntries);
		if (failure !== undefined) throw failure.cause;
	}

	isSettlementEntryOnActiveBranch(id: string, order: number): boolean {
		let cursor = this.leafId;
		while (cursor !== null) {
			const entry = this.byId.get(cursor);
			const currentOrder = this.entryOrdersById.get(cursor);
			if (entry === undefined || currentOrder === undefined || currentOrder < order) return false;
			if (cursor === id) return currentOrder === order;
			cursor = entry.parentId;
		}
		return false;
	}

	async appendSettlementMessage(message: AssistantMessage | ToolResultMessage): Promise<SettlementEntryReceipt> {
		const kind = this.settlementBackend();
		const sessionId = this.getSessionId();
		const parentId = this.leafId;
		const path = this.sessionFile;
		// The entry can be installed in the mirror before the unbound first-write drains.
		// Capture that exact operation; a subsequent header write can't acknowledge this entry.
		const deferred = kind === "durable" && this.durable === undefined ? this.headerWrite : undefined;
		const mirror = this.fileEntries;
		const entryId = this.appendOwnedMessage(message);
		const entry = this.byId.get(entryId);
		const order = this.entryOrdersById.get(entryId);
		if (entry?.type !== "message" || entry.parentId !== parentId || order === undefined
			|| this.getMessageEntryPosition(message)?.entryId !== entryId) {
			throw new Error("Mistral settlement could not verify the installed transcript entry");
		}
		try {
			await deferred;
		} catch (cause) {
			// The assistant/result is already in this mirror. A later first-write retry would
			// serialize it without its receipt, even if it was triggered by lifecycle bookkeeping.
			this.rejectedSettlementMirrors.set(mirror, { cause });
			throw cause;
		}
		if (path !== this.sessionFile || sessionId !== this.getSessionId() || this.settlementBackend() !== kind
			|| (kind === "durable" && !this.flushed && this.durable === undefined)) {
			throw new Error("Mistral settlement could not verify the transcript authority");
		}
		return { kind, manager: this, sessionId, parentId, entryId, order, message };
	}

	/** Give an unclaimed in-memory session its first file without rebuilding or changing its identity. */
	async enablePersistence(): Promise<void> {
		if (this.persist) return;
		const dir = getDefaultSessionDirPath(this.cwd);
		await mkdir(dir, { recursive: true });
		const header = this.fileEntries[0] as SessionHeader;
		const path = join(dir, `${header.timestamp.replace(/[:.]/g, "-")}_${this.sessionId}.jsonl`);
		reserveSessionWrite(path);
		this.sessionDir = dir;
		this.sessionFile = path;
		this.persist = true;
		registerSessionWriter(this);
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	/**
	 * Where this folder lists its sessions and creates new ones. A session opened from another app's
	 * registered store keeps its per-session state beside its file (`getSessionDir()`), but listing and
	 * new files stay in this folder's own session dir, never in that store (omo-desktop-app#8097).
	 */
	getHomeSessionDir(): string {
		return this.homeSessionDir ?? this.sessionDir;
	}

	/**
	 * Called right after opening a picked session (`/resume`, `--resume`): when its file lives in another
	 * app's registered store, this folder's own session dir stays the home for listing and new sessions.
	 */
	async adoptHomeSessionDir(): Promise<void> {
		if (!(await isSharedSessionStoreDir(this.sessionDir))) return;
		const home = getDefaultSessionDirPath(this.cwd);
		if (this.persist) await mkdir(home, { recursive: true });
		this.homeSessionDir = home;
	}

	usesDefaultSessionDir(): boolean {
		return this.getHomeSessionDir() === getDefaultSessionDirPath(this.cwd);
	}

	private moveToHomeSessionDir(): string {
		this.sessionDir = this.getHomeSessionDir();
		this.homeSessionDir = undefined;
		return this.sessionDir;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	/** Who may write this file now, from the same fold every persisted write is checked against. */
	getOwnership(): SessionOwnership {
		// A session that persists nothing never reaches the write guard (`_persist` returns first), so ownership must
		// not refuse it either: admission and the write path answer the same (senpi#5922).
		if (!this.persist || !this.sessionFile) return { writable: true };
		return this.writeGuard.ownership(this.fileEntries);
	}

	/**
	 * Exposes the resident store for out-of-band string lifecycles such as the
	 * agent's runtime message state (tokenized while idle, hydrated per turn).
	 */
	getResidentStore(): ResidentStringStore {
		return this.residentStore;
	}

	getResidentStoreStats(): ResidentStoreStats {
		return this.residentStore.stats();
	}

	/**
	 * Writes the buffered header (and anything buffered behind it) through an exclusive create, as
	 * the first assistant message would, and appends every later entry immediately. A session that
	 * is exposed to other processes needs its id on disk first: a reopen of a missing file mints a
	 * new id. The write is asynchronous (the session path never blocks on the filesystem); entries
	 * persisted while it runs are appended by it before the transcript counts as flushed.
	 */
	persistHeaderNow(): Promise<void> {
		const failure = this.rejectedSettlementMirrors.get(this.fileEntries);
		if (failure !== undefined) return Promise.reject(failure.cause);
		if (!this.persist || !this.sessionFile || this.flushed) return this.headerWrite ?? this.transcriptFile.ready;
		const sessionFile = this.sessionFile;
		const durable = this.durable;
		if (this.bindPending) this.bindRaced = true;
		if (durable && this.headerWrite === undefined) {
			try {
				durable.commitRewrite(this._headerLine(), this._storedEntries(this.fileEntries));
			} catch (error) {
				return Promise.reject(error);
			}
		}
		// Bound: the store already took the header; a failed file write is a projection warning, never the caller's error.
		this.headerWrite ??= (
			durable
				? this._writeHeaderAsync(sessionFile).then(
						() => durable.recordWhole(sessionFile),
						(error: unknown) => durable.projectionFailed(sessionFile, error),
					)
				: this._writeHeaderAsync(sessionFile)
		).finally(() => {
			this.headerWrite = undefined;
		});
		return this.headerWrite;
	}

	isTranscriptFlushed(): boolean {
		return this.flushed;
	}

	/**
	 * Resolves once every entry appended so far is committed to this session's backend, and rejects when it is not.
	 * An append returns its entry id while the first header write is still running (the entry is buffered behind it)
	 * and before any conversation entry forced the first flush, so an id alone is not a commit (senpi#5867). A
	 * session without a file has no backend to wait for: its entries are held only in memory, and this resolves.
	 */
	async transcriptCommitted(): Promise<void> {
		if (!this.persist || !this.sessionFile) return;
		// The header write appends everything buffered behind it before it counts as flushed; it rejects when it failed.
		while (this.headerWrite !== undefined) await this.headerWrite;
		if (!this.flushed) {
			throw new Error("transcript_not_committed: the session file holds none of these entries yet", {
				cause: this.adoptionFailure,
			});
		}
	}

	/**
	 * Removes the session file when this process created it with persistHeaderNow() and it holds only
	 * setup entries (header, model, thinking level, configuration, labels), `custom` entries their
	 * writer marked `startupBookkeeping` (the startup rules scan, repository identity) and engine lifecycle
	 * bookkeeping (senpi#3864, including a file that bookkeeping created itself), then returns to
	 * buffering so a later entry cannot recreate a header-less file; those entries reach disk again with
	 * the first message (senpi#3263). Any message (user, assistant, `!cmd`), delivered `custom_message`,
	 * session name, other `custom` entry (such as a paid cache prewarm or a todo list) or usage record
	 * keeps the file, and a file opened from disk is never deleted here.
	 */
	async discardHeaderOnlyFile(): Promise<boolean> {
		await this.headerWrite;
		if (!this.persist || !this.sessionFile || !this.flushed) return false;
		if (this.ownedHeaderFile !== this.sessionFile) return false;
		if (!this.fileEntries.every(isDisposableEntry)) return false;
		await rm(this.sessionFile, { force: true });
		this.ownedHeaderFile = undefined;
		this.flushed = false;
		this.transcriptFile.reset();
		return true;
	}

	private async _writeHeaderAsync(sessionFile: string): Promise<void> {
		this.writeFence.assertOwned(sessionFile);
		reserveSessionWrite(sessionFile);
		const entries = this.fileEntries;
		const serialize = (batch: readonly FileEntry[]): string =>
			batch.map((e) => `${this._transcriptEntryBytes(e)}\n`).join("");
		let written = 0;
		let handle: FileHandle | undefined = await open(sessionFile, "wx");
		try {
			while (written < entries.length) {
				const batch = entries.slice(written);
				written += batch.length;
				await handle.writeFile(serialize(batch));
			}
			const closing = handle;
			if (this.capturesTranscriptBase && this.sessionFile === sessionFile && this.fileEntries === entries) {
				this._captureTranscriptBase(captureFileIdentity(closing.fd, sessionFile));
				await this.transcriptFile.ready;
			}
			handle = undefined;
			await closing.close();
			// Entries persisted while the handle closed: append until a pass finds nothing new.
			while (written < entries.length && this.sessionFile === sessionFile && this.fileEntries === entries) {
				const batch = entries.slice(written);
				written += batch.length;
				await appendFile(sessionFile, serialize(batch));
			}
		} catch (error) {
			// This write created the file: a part-written one would fail every later first flush with
			// EEXIST while the entries it was carrying stayed in memory only. Nothing counts as flushed yet.
			return discardFailedFirstFlushAsync(sessionFile, handle, error);
		}
		// Synchronous with the last check above: no entry can land between it and the flag.
		if (this.sessionFile === sessionFile && this.fileEntries === entries && written === entries.length) {
			this.flushed = true;
			this.ownedHeaderFile = sessionFile;
			this.transcriptBytes = new WeakMap();
			const persistence = this.transcriptJournal && this._transcriptPersistence();
			if (persistence) this.transcriptJournal?.record({ kind: "persisted", persistence });
		}
	}

	/**
	 * The first flush found the minted file holding this session's header, written by a second manager that opened the
	 * path first (senpi#3904). Appends every buffered entry after that header; a file holding anything beyond the one
	 * header line is never touched. That manager may append at any time and no lock excludes it, so every append is a
	 * compare-and-append (OwnedAppend) and nothing is ever cut: a failure before the first byte lets the next
	 * conversation entry retry, a failure after it leaves the bytes in place and later adoptions refuse the file. Never
	 * rejects: a failure stays readable through transcriptCommitted().
	 */
	private async _adoptHeaderAsync(sessionFile: string, adopted: SessionHeader, collision: unknown): Promise<void> {
		this.writeFence.assertOwned(sessionFile);
		const entries = this.fileEntries;
		const serialize = (batch: readonly FileEntry[]): Buffer =>
			Buffer.from(batch.map((e) => `${this._transcriptEntryBytes(e)}\n`).join(""));
		let handle: FileHandle | undefined;
		let failure: unknown;
		try {
			handle = await open(sessionFile, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
			const { size } = await handle.stat();
			if (size === 0 || size > MAX_SESSION_HEADER_SCAN_BYTES) throw collision;
			const bytes = Buffer.alloc(size);
			const { bytesRead } = await handle.read(bytes, 0, size, 0);
			if (bytesRead !== size || bytes.indexOf(10) !== size - 1) throw collision;
			if (parseSessionHeaderCandidate(bytes.toString("utf8"))?.id !== adopted.id) throw collision;
			if (this.capturesTranscriptBase && this.sessionFile === sessionFile && this.fileEntries === entries) {
				this._captureTranscriptBase(captureFileIdentity(handle.fd, sessionFile));
				await this.transcriptFile.ready;
			}
			const appended = new OwnedAppend(handle, sessionFile, size);
			// entries[0] is this manager's own header; the file keeps the one it found. Entries persisted while an append
			// runs are picked up by the next pass, until a pass finds nothing new.
			let written = 1;
			while (written < entries.length && this.sessionFile === sessionFile && this.fileEntries === entries) {
				const batch = entries.slice(written);
				written += batch.length;
				await appended.append(serialize(batch));
			}
		} catch (error) {
			failure = error;
		}
		try {
			await handle?.close();
		} catch (closing) {
			failure ??= closing;
		}
		if (failure !== undefined) {
			this.adoptionFailure = failure;
			return;
		}
		// Synchronous with the last check above: no entry can land between it and the flag.
		if (this.sessionFile === sessionFile && this.fileEntries === entries) {
			entries[0] = adopted;
			this.adoptionFailure = undefined;
			this.flushed = true;
			this.transcriptBytes = new WeakMap();
			const persistence = this.transcriptJournal && this._transcriptPersistence();
			if (persistence) this.transcriptJournal?.record({ kind: "persisted", persistence });
		}
	}

	/**
	 * A new session file is created only once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing the agent without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes (#10000).
	 * An explicit persistHeaderNow() still writes the header first: a session exposed to other
	 * processes needs its id on disk before any conversation.
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(isConversationEntry);
	}

	/**
	 * Receives each repair of this session's file once (senpi#4295): a torn tail set aside on open, or the fragment of a
	 * failed append set aside before the next one. Repairs made before a listener exists are delivered on registration.
	 */
	onRecovery(listener: (recovery: SessionRecovery) => void): () => void {
		this.recoveryListener = listener;
		for (const recovery of this.pendingRecoveries.splice(0)) listener(recovery);
		return () => {
			if (this.recoveryListener === listener) this.recoveryListener = undefined;
		};
	}

	private _reportRecovery(recovery: SessionRecovery): void {
		if (this.recoveryListener === undefined) this.pendingRecoveries.push(recovery);
		else this.recoveryListener(recovery);
	}

	private _settleFinalLine(sessionFile: string, cause: SessionRecoveryCause): void {
		const repair = terminateFinalSessionLine(sessionFile, cause);
		if (repair?.kind === "set_aside") this._reportRecovery(repair.recovery);
		if (repair?.kind === "deferred") {
			this.tailMayBeTorn = true;
			this.tornTailCause = cause;
		}
	}

	/**
	 * Writes `entry`, which is not in `fileEntries` yet, before memory commits it. A throw means the
	 * file did not take the entry, so the caller commits nothing and no later entry can chain onto it.
	 */
	_persist(entry: SessionEntry): string | undefined {
		if (!this.persist || !this.sessionFile) return;
		this._assertSettlementMirrorWritable();
		this.writeGuard.assertWritable(this.fileEntries, entry, this.sessionFile);
		this.writeFence.assertOwned(this.sessionFile);
		reserveSessionWrite(this.sessionFile);
		// S20b: while bound, the store takes each entry first (a refusal throws here, nothing taken); today's file write
		// below is then its projection, and a failure there is a projection warning, never the caller's error.
		const durable = this.durable;
		if (this.bindPending) this.bindRaced = true;

		if (this.flushed) {
			// Bound: the store takes the entry before any file work; a refusal throws here and nothing was taken.
			const bound = durable ? this._commitBoundAppend(durable, entry) : undefined;
			if (durable && bound && durable.projectionStale()) {
				durable.scheduleRepair(this.sessionFile);
				return bound.line;
			}
			if (this.tailMayBeTorn) {
				try {
					const recovery = truncateToLastCompleteLine(this.sessionFile, this.tornTailCause);
					this.tailMayBeTorn = false;
					if (recovery !== undefined) this._reportRecovery(recovery);
				} catch (error) {
					if (!durable || !bound) throw error;
					durable.projectionFailed(this.sessionFile, error);
					return bound.line;
				}
			}
			const bytes = bound?.line ?? this._transcriptEntryBytes(entry);
			try {
				appendFileSync(this.sessionFile, `${bytes}\n`);
			} catch (error) {
				this.tailMayBeTorn = true;
				this.tornTailCause = sessionRecoveryCause(error);
				if (!durable || !bound) throw error;
				durable.projectionFailed(this.sessionFile, error);
				return bytes;
			}
			if (durable && bound) durable.projected(this.sessionFile, bound);
			return bytes;
		}

		// Entries stay in memory only until the branch holds a user or assistant message; then all are
		// written (#10000: the prompt reaches disk even if the first turn never completes).
		const durableLifecycle = entry.type === "custom" && LIFECYCLE_ENTRY_TYPES.has(entry.customType);
		if (!isConversationEntry(entry) && !durableLifecycle && !this._hasConversation()) return;
		if (this.headerWrite && durableLifecycle) {
			throw new Error("Lifecycle append requires the pending session header write to finish");
		}
		if (durable) {
			durable.commitRewrite(this._headerLine(), this._storedEntries([...this.fileEntries, entry]));
			if (durable.projectionStale()) {
				this.flushed = true;
				durable.scheduleRepair(this.sessionFile);
				return this._transcriptEntryBytes(entry);
			}
		}

		// An asynchronous header write owns the file until it finishes, and appends this entry.
		if (this.headerWrite) return;
		let fd: number;
		try {
			fd = openSync(this.sessionFile, "wx");
		} catch (error) {
			if (durable) {
				this.flushed = true;
				durable.projectionFailed(this.sessionFile, error);
				return this._transcriptEntryBytes(entry);
			}
			if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
			// A second manager that opened the minted path may have written just this session's header (senpi#3904).
			// Another id refuses here, file untouched; the same id is adopted asynchronously, and the adoption appends
			// this entry once the caller has buffered it.
			const adopted = readSessionHeader(this.sessionFile);
			if (adopted?.id !== this.sessionId) throw error;
			const sessionFile = this.sessionFile;
			this.headerWrite = this._adoptHeaderAsync(sessionFile, adopted, error).finally(() => {
				this.headerWrite = undefined;
			});
			return;
		}
		let bytes: string | undefined;
		try {
			for (const e of [...this.fileEntries, entry]) {
				const serialized = this._transcriptEntryBytes(e);
				writeFileSync(fd, `${serialized}\n`);
				if (e === entry) bytes = serialized;
			}
		} catch (error) {
			if (!durable) discardFailedFirstFlush(this.sessionFile, fd, error);
			// Bound: the store holds every entry, so the half-written file is discarded and the failure is a warning.
			let failure: unknown = error;
			try {
				discardFailedFirstFlush(this.sessionFile, fd, error);
			} catch (discarded) {
				failure = discarded;
			}
			this.flushed = true;
			durable.projectionFailed(this.sessionFile, failure);
			return this._transcriptEntryBytes(entry);
		}
		if (this.capturesTranscriptBase) this._captureTranscriptBase(captureAndCloseFileIdentity(fd, this.sessionFile));
		else closeSync(fd);
		this.flushed = true;
		if (!this.capturesTranscriptBase) this.transcriptBytes = new WeakMap();
		// Lifecycle bookkeeping created this file before any conversation, so an empty session can still discard it.
		if (!isConversationEntry(entry) && !this._hasConversation()) this.ownedHeaderFile = this.sessionFile;
		durable?.recordWhole(this.sessionFile);
		return bytes;
	}

	private _commitBoundAppend(durable: DurableSessionBinding, entry: SessionEntry): StoredEntry {
		const stored = { key: storeKeyOf(entry.id), line: this._transcriptEntryBytes(entry) };
		durable.commitAppend([stored]);
		return stored;
	}

	/**
	 * S20b: binds this session to the durable store (opt-in; the Bun default is S21b). From here every write commits to
	 * the store first and the JSONL is its projection. Ends when this manager switches to another session file.
	 */
	async bindDurableStore(binding: DurableStoreBinding): Promise<void> {
		this._assertSettlementMirrorWritable();
		const sessionFile = this.sessionFile;
		if (!this.persist || sessionFile === undefined) {
			throw new Error("only a persisted session with a file path can be bound to the durable store");
		}
		this.bindPending = true;
		this.bindRaced = false;
		let opened: Awaited<ReturnType<typeof DurableSessionBinding.open>>;
		try {
			opened = await DurableSessionBinding.open(
				binding,
				sessionFile,
				this.sessionId,
				this._headerLine(),
				(warning) => {
					for (const listener of this.projectionWarningListeners) listener(warning);
				},
				{
					beforeWrite: (path) => {
						this.writeFence.assertOwned(path);
						reserveSessionWrite(path);
					},
					afterReplace: (_path, identity) => {
						if (this.capturesTranscriptBase) this._captureTranscriptBase(Promise.resolve(identity), this.fileEntries);
					},
				},
			);
		} finally {
			this.bindPending = false;
		}
		if (this.sessionFile !== sessionFile) {
			throw new Error(`the session moved to another file while it was being bound: ${sessionFile} was not bound`);
		}
		const { session, reprojected } = opened;
		// Writes that landed while the bind was pending went to the file unbound: the store takes the session as this
		// manager holds it, and a file the bind reprojected from the older store image is reprojected again from it.
		if (this.bindRaced) {
			session.commitRewrite(this._headerLine(), this._storedEntries(this.fileEntries));
			if (reprojected) session.markProjectionStale(sessionFile);
		} else if (reprojected) {
			this.reloadFromDisk();
		}
		this.durable = session;
	}

	/** Resolves once the durable binding's deferred projection work (ledger records, reprojection) has run. */
	settleDurableProjection(): Promise<void> {
		return this.durable?.settled() ?? Promise.resolve();
	}

	/** Every projection write that failed after its store commit, one warning per failed write. */
	onProjectionWarning(listener: (warning: ProjectionWarning) => void): () => void {
		this.projectionWarningListeners.add(listener);
		return () => {
			this.projectionWarningListeners.delete(listener);
		};
	}

	private _headerLine(): string {
		const header = this.fileEntries.find((entry) => entry.type === "session");
		if (header === undefined) throw new Error("the session has no header to bind");
		return this._transcriptEntryBytes(header);
	}

	private _storedEntries(entries: readonly FileEntry[]): { key: string; line: string }[] {
		return this._hydrate(entries).flatMap((entry) =>
			entry.type === "session" ? [] : [{ key: storeKeyOf(entry.id), line: this._transcriptEntryBytes(entry) }],
		);
	}

	private _appendEntry(
		entry: SessionEntry,
		shareable?: object,
		recoveryOwner?: RecoveryCarrier,
		flow?: () => TranscriptFlow | undefined,
	): void {
		const residentEntry = this.residentStore.externalize(entry);
		const bytes = this._persist(residentEntry);
		const committed = this._shareMessage(residentEntry, shareable);
		this._commitEntry(committed);
		if (this.transcriptJournal) {
			const serialized = bytes ?? this._transcriptEntryBytes(residentEntry);
			if (this.persist && !this.transcriptFile.unavailable && (!this.flushed || !this.transcriptFile.identity))
				this.transcriptBytes.set(committed, serialized);
			const change = flow?.();
			this.transcriptJournal.record({
				kind: "append",
				id: residentEntry.id,
				type: residentEntry.type,
				parentId: residentEntry.parentId,
				entry: serialized,
				persistence: this._transcriptPersistence(),
				...(recoveryOwner ? { owningMessageId: recoveryOwner.messageId, recoveryEpoch: recoveryOwner.epoch } : {}),
				...(change ? { flow: change } : {}),
			});
		}
	}

	/**
	 * senpi#2537: the mirror used to hold its own JSON copy of every message the agent persisted, so each
	 * message's object and array skeleton was resident twice (strings were already shared). For a message
	 * that is plain JSON with no resident token, the mirror keeps a shallow copy instead: its own object
	 * (context projections tag it, never the agent's object), sharing the agent's content arrays. The file
	 * holds what `_persist` wrote, and a reload reads the same JSON. Anything else keeps the JSON copy: a
	 * resident token means the idle release may tokenize the agent's strings in place later, and a
	 * non-JSON value (a Date, NaN, a class instance) would make the mirror differ from a reload.
	 */
	private _shareMessage(residentEntry: SessionEntry, shareable: object | undefined): SessionEntry {
		if (shareable === undefined || residentEntry.type !== "message") return residentEntry;
		if (!this.residentStore.isTokenFree(residentEntry)) return residentEntry;
		if (!isPlainJson(shareable)) return residentEntry;
		const shared = { ...residentEntry, message: { ...shareable } as SessionMessageEntry["message"] };
		this.residentStore.adoptTokenFree(shared);
		return shared;
	}

	private _commitEntry(residentEntry: SessionEntry): void {
		this.fileEntries.push(residentEntry);
		this.entryOrdersById.set(residentEntry.id, this.fileEntries.length - 1);
		this.leafId = residentEntry.id;
		this.fullEntryCount++;
		this._accumulateUsage(residentEntry);
		this._noteSessionFlags(residentEntry);
		this.mutationCount++;
	}

	private _noteSessionFlags(entry: SessionEntry): void {
		const archived = archivedFlagOf(entry, this.sessionId);
		if (archived !== undefined) this.archivedCache = archived;
		const settled = settledStateOf(entry, this.sessionId);
		if (settled !== undefined) this.settledCache = settled;
	}

	/**
	 * Append an already-materialized entry without rewriting its identity or tree
	 * fields. This is the transport seam for entries captured by another manager.
	 */
	appendEntry(entry: SessionEntry): void {
		this._appendEntry(entry);
		const order = this.entryOrdersById.get(entry.id);
		if (entry.type === "message" && order !== undefined) {
			this.messageEntryPositions.set(entry.message, { entryId: entry.id, order });
		}
		if (entry.type === "session_info") this.sessionNameCache = entry.name?.trim() || undefined;
		if (entry.type === "label") {
			if (entry.label) {
				this.labelsById.set(entry.targetId, entry.label);
				this.labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				this.labelsById.delete(entry.targetId);
				this.labelTimestampsById.delete(entry.targetId);
			}
		}
	}

	/**
	 * Fold one entry into the running usage totals. Totals iterate ALL entries
	 * (not branch-scoped), matching the footer hot path's historical semantics.
	 */
	private _accumulateUsage(entry: SessionEntry): void {
		if (entry.type !== "message" || entry.message.role !== "assistant") return;
		const usage = entry.message.usage;
		// Assistant messages persisted without usage (e.g. aborted/error turns in
		// older session files) contribute nothing to the running totals.
		if (!usage) return;
		this.usageTotals.input += usage.input;
		this.usageTotals.output += usage.output;
		this.usageTotals.cacheRead += usage.cacheRead;
		this.usageTotals.cacheWrite += usage.cacheWrite;
		this.usageTotals.cost += usage.cost?.total ?? 0;
		if (usage.costUnknown) this.usageTotals.costUnknown = true;
		const latestPromptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		this.usageTotals.latestCacheHitRate =
			latestPromptTokens > 0 ? (usage.cacheRead / latestPromptTokens) * 100 : undefined;
	}

	/**
	 * O(1) running usage totals across ALL session entries (not branch-scoped).
	 * Maintained incrementally; identical to summing usage over getEntries().
	 */
	getUsageTotals(): UsageTotals {
		return this.usageTotals;
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): string {
		return this._appendMessage(message, false);
	}

	/**
	 * `appendMessage` for a message the session's own agent produced and whose content it does not change
	 * after it is persisted (senpi#2537). The mirror keeps a shallow copy that shares the message's content
	 * instead of a full JSON copy (see `_shareMessage` for when it falls back). `appendMessage` keeps the
	 * full copy: a caller may still change its object after appending.
	 */
	appendOwnedMessage(
		message: Message | CustomMessage | BashExecutionMessage,
		options?: {
			readonly inputSource?: InputSource | undefined;
			readonly recoveryOwner?: RecoveryCarrier;
			/** The message's bridge-started calls, content index to the key minted with their start (RULING-127 (b)). */
			readonly bridgedCalls?: ReadonlyMap<number, string>;
		},
	): string {
		return this._appendMessage(message, true, options?.inputSource, options?.recoveryOwner, options?.bridgedCalls);
	}

	/** `entry` as the session file holds it: its persisted call keys back in place (RULING-127 (c)). */
	persistedEntry(entry: SessionEntry): FileEntry {
		return this.callKeys.decorate(entry);
	}

	private _appendMessage(
		message: Message | CustomMessage | BashExecutionMessage,
		owned: boolean,
		inputSource?: InputSource,
		recoveryOwner?: RecoveryCarrier,
		bridgedCalls?: ReadonlyMap<number, string>,
	): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
			...(inputSource === undefined ? {} : { inputSource }),
		};
		if (message.role === "assistant") this.callKeys.recordAssistant(entry, recoveryOwner?.messageId, bridgedCalls);
		if (message.role === "toolResult") this.callKeys.recordResult(entry, this.leafId, (id) => this.byId.get(id));
		this._appendEntry(entry, owned ? message : undefined, recoveryOwner);
		const order = this.entryOrdersById.get(entry.id);
		if (order !== undefined) {
			this.messageEntryPositions.set(message, { entryId: entry.id, order });
		}
		return entry.id;
	}

	/** Runtime append position for this exact persisted message object, if known. */
	getMessageEntryPosition(message: AgentMessage): Readonly<{ entryId: string; order: number }> | undefined {
		return this.messageEntryPositions.get(message);
	}

	/** Runtime/file append position for an entry, used with getMessageEntryPosition(). */
	getEntryOrder(entryId: string): number | undefined {
		return this.entryOrdersById.get(entryId);
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(
		thinkingLevel: string,
		thinkingSelection?: ThinkingSelection,
		trigger?: ModelChangeOrigin,
		model?: { readonly provider: string; readonly id: string },
	): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
			thinkingSelection,
			...(trigger === undefined ? {} : { triggerSource: trigger.source }),
			...(trigger?.actor === undefined ? {} : { triggerActor: trigger.actor }),
			...(trigger?.effectId === undefined ? {} : { effectId: trigger.effectId }),
			...(model === undefined ? {} : { provider: model.provider, modelId: model.id }),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a durable Responses configuration update as child of current leaf. */
	appendConfigurationUpdate(effort: string): string {
		const entry: ConfigurationUpdateEntry = {
			type: "configuration_update",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			reasoning: { effort },
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Append a refused model switch (#1526). The refusal happens before any
	 * `model_change` is written, so without this the attempt leaves no trace.
	 */
	appendModelChangeRejected(
		details: Omit<ModelChangeRejectedEntry, "type" | "id" | "parentId" | "timestamp">,
	): string {
		const entry: ModelChangeRejectedEntry = {
			type: "model_change_rejected",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			...details,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(
		provider: string,
		modelId: string,
		reason?: "fallback" | "fallback-revert",
		originalProvider?: string,
		originalModelId?: string,
		attribution?: { readonly origin: ModelChangeOrigin; readonly duringTurn: boolean },
	): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
			reason,
			originalProvider,
			originalModelId,
			...(attribution === undefined ? {} : { source: attribution.origin.source }),
			...(attribution?.origin.actor === undefined ? {} : { actor: attribution.origin.actor }),
			...(attribution?.duringTurn ? { duringTurn: true } : {}),
			...(attribution?.origin.effectId === undefined ? {} : { effectId: attribution.origin.effectId }),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append model-attributed usage that does not participate in LLM context. Returns the appended entry. */
	appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			kind,
			provider,
			model,
			usage,
			...(note ? { note } : {}),
		};
		this._appendEntry(entry);
		return entry;
	}

	/** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		const timestamp = new Date().toISOString();
		const from = this._structuralProjection();
		// System prompts are never paged (senpi#3968), so the store resolves every token they hold.
		const systemMessage = getCurrentSystemMessage(
			from.messages.map((message) => (message.role === "system" ? this.residentStore.materialize(message) : message)),
		);
		const firstUserMessage = this._briefBeforeKeptWindow(firstKeptEntryId);
		const id = generateId(this.idsInUse);
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			details,
			usage,
			fromHook,
			...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
			...(firstUserMessage ? { firstUserMessage } : {}),
		};
		this._appendEntry(entry, undefined, undefined, () =>
			compactionFlow(from.entries, this._structuralProjection().entries),
		);
		this._trimMirrorAfterCompaction(entry);
		return entry.id;
	}

	/**
	 * Release what outlives this manager in the process: the shared host's write
	 * grant and the blob directory backing its resident mirror. The session JSONL
	 * is untouched - it is the authority the next reader loads from. Idempotent.
	 */
	dispose(): void {
		const disposal = this.disposal;
		this.disposal = new AbortController();
		disposal.abort(new SessionDisposedError());
		for (const reader of this.liveReaders) void reader.close();
		this.liveReaders.clear();
		this.transcriptFile.reset();
		unregisterSessionWriter(this);
		this._releaseBlobsDirUnlessShared();
	}

	/**
	 * The blob directory is keyed by session id, so every live manager over the same
	 * session file hydrates from it. Removing it while one of them is still reading
	 * would cost that manager a full JSONL recovery per evicted string, so the last
	 * owner to let go is the one that clears it.
	 */
	private _releaseBlobsDirUnlessShared(): void {
		const blobsDir = this.residentStore.resolvedBlobsDir();
		if (!blobsDir) return;
		if (this.sessionFile && hasOtherLiveSessionWriter(this.sessionFile, this)) return;
		this._removeBlobsDir(blobsDir);
	}

	private _removeBlobsDir(dir: string): void {
		try {
			rmSync(dir, { force: true, recursive: true });
		} catch {}
	}

	/**
	 * The brief a compaction keeping `firstKeptEntryId` onward must pin (oh-my-openagent#9570): the one an earlier
	 * compaction pinned, or the first user message when the new kept window starts after it. Resolved from the
	 * entry's line, since a loaded entry is only a skeleton.
	 */
	private _briefBeforeKeptWindow(firstKeptEntryId: string | null): SessionBrief | undefined {
		const path = this._structuralBranch();
		const located = findSessionBrief(this._structuralProjection().entries);
		if (!located) return undefined;
		if (located.holder.type === "message" && firstKeptEntryId !== null) {
			const keptIndex = path.findIndex((entry) => entry.id === firstKeptEntryId);
			if (keptIndex >= 0 && path.findIndex((entry) => entry.id === located.holder.id) >= keptIndex) return undefined;
		}
		const [holder] = this._hydrate([located.holder]);
		const brief =
			holder.type === "compaction"
				? holder.firstUserMessage
				: holder.type === "message" && holder.message.role === "user"
					? { entryId: holder.id, message: holder.message }
					: undefined;
		return brief && { entryId: brief.entryId, message: this.residentStore.materialize(brief.message) };
	}

	private _trimMirrorAfterCompaction(compaction: CompactionEntry): void {
		if (!this.persist) return;
		const firstKeptIndex = this.fileEntries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		const compactionIndex = this.fileEntries.findIndex((entry) => entry.id === compaction.id);
		if (firstKeptIndex < 0 || compactionIndex < firstKeptIndex) return;
		// The synchronous folds catch up before the trim drops entries they have not folded yet (senpi#3968).
		this.historyReductions.keepRegisteredFolds();

		const verbatimStart = this.fileEntries.length - (this.fullEntryCount - this.verbatimFromCount);
		const header = this.fileEntries.find((entry) => entry.type === "session");
		const branchIds = new Set(this._structuralBranch().map((entry) => entry.id));
		let firstVerbatimIndex = Math.max(firstKeptIndex, verbatimStart);
		for (let i = firstVerbatimIndex; i < compactionIndex; i++) {
			if (!branchIds.has(this.fileEntries[i].id)) firstVerbatimIndex = i + 1;
		}
		this.verbatimFromCount = this.fullEntryCount - (compactionIndex + 1 - firstVerbatimIndex);
		const retained = [
			...retainedBeforeWindow(this.fileEntries.slice(0, firstKeptIndex), branchIds),
			...this.fileEntries.slice(firstKeptIndex, compactionIndex + 1).filter((entry) => branchIds.has(entry.id)),
		];
		let parentId: string | null = null;
		for (const entry of retained) {
			if (entry.type !== "session") entry.parentId = parentId;
			parentId = entry.type === "session" ? null : entry.id;
		}
		const retainedIds = new Set(retained.map((entry) => entry.id));
		const trimmed = this.fileEntries.flatMap((entry) =>
			entry.type !== "session" && !retainedIds.has(entry.id) ? [entry.id] : [],
		);
		this.trimmedIds.addAll(trimmed);
		this.callKeys.forget(trimmed);
		this.residentStore.spillResident();
		this.mirrorTrimmed = true;
		this.fileEntries = [header, ...retained]
			.filter((entry): entry is FileEntry => entry !== undefined)
			.map((entry) => this._resident(entry));
		this._buildIndex();
		this.mutationCount++;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. */
	appendCustomEntry(customType: string, data?: unknown, options?: { startupBookkeeping?: boolean }): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			...(options?.startupBookkeeping === true ? { startupBookkeeping: true as const } : {}),
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		this.sessionNameCache = sanitizedName || undefined;
		return entry.id;
	}

	/**
	 * Get the current session name from the latest session_info entry, if any.
	 * O(1): the value is maintained incrementally on appendSessionInfo() and index rebuilds.
	 */
	getSessionName(): string | undefined {
		return this.sessionNameCache;
	}

	/**
	 * Whether the newest `session_archived` entry naming this session archives it (senpi#6677). O(1): kept on append
	 * and index rebuilds, so a listing never materializes the history of an idle trimmed session.
	 */
	isArchived(): boolean {
		return this.archivedCache;
	}

	/** The newest `session_settled` entry naming this session (the Done flag); O(1) like `isArchived()`. */
	getSettled(): SessionSettled {
		return this.settledCache;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Extension identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
		options?: { readonly recoveryOwner?: RecoveryCarrier },
	): string {
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType,
			content,
			display,
			details,
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry, undefined, options?.recoveryOwner);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		if (
			replacement !== null &&
			(typeof replacement !== "object" ||
				!("content" in replacement) ||
				(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
		) {
			throw new Error("Context edit replacement must be null or contain string/array content");
		}
		const target = this.byId.get(targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (!this._structuralBranch().some((entry) => entry.id === targetId)) {
			throw new Error(`Entry ${targetId} is not on the active branch`);
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
		const targetRole = target.type === "message" ? target.message.role : "custom";
		const normalizedReplacement =
			replacement !== null &&
			(targetRole === "assistant" || targetRole === "toolResult") &&
			typeof replacement.content === "string"
				? { content: [{ type: "text" as const, text: replacement.content }] }
				: replacement;
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: normalizedReplacement,
		};
		this._appendEntry(entry, undefined, undefined, () => {
			const edited = this.byId.get(targetId);
			return contextEditFlow(
				entry,
				edited && this._flowMessage(ownedFlowMessage(projectContextEntry(edited, entry)[0])),
			);
		});
		return entry.id;
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	getLeafId(): string | null {
		return this.leafId;
	}

	/**
	 * The entry when every string of it is held in memory (an entry this process appended), without IO; undefined for an
	 * entry the mirror does not hold or a loaded entry, whose content stays in the file (senpi#3968, senpi#7775). For the session's own synchronous
	 * publishing of what it just appended; any other reader awaits `getEntry`.
	 */
	peekEntry(id: string): SessionEntry | undefined {
		const entry = this.byId.get(id);
		if (entry === undefined) return undefined;
		let missing = false;
		const materialized = this.residentStore.materialize(entry, () => {
			missing = true;
			return undefined;
		});
		if (missing) return undefined;
		this._bindMessagePositions([materialized]);
		return materialized;
	}

	/**
	 * The leaf path, root first, as the mirror holds it, without IO (senpi#3968): every loaded entry is its skeleton, with
	 * no content of its own (senpi#7775, `session-entry-skeleton.ts` lists what a skeleton keeps). For the session core's
	 * synchronous structural readers only (ids, types, timestamps, roles, usage, stop reasons, tool call ids, custom types
	 * and the session-core state records); never pass it to code that reads content, and never hand it to an extension.
	 * Readers of bodies await `getBranch`.
	 */
	getBranchStructure(): SessionEntry[] {
		return this._structuralBranch();
	}

	/** The leaf entry with its bodies, read from the session file (senpi#3968). */
	async getLeafEntry(options?: ReadOptions): Promise<SessionEntry | undefined> {
		const entry = this.leafId ? this.byId.get(this.leafId) : undefined;
		if (entry === undefined) return undefined;
		const [materialized] = await this._read(options, (reader) => reader.materialize([entry]));
		return materialized;
	}

	/** The entry with its bodies; an entry a compaction trimmed from the mirror is found in the whole history. */
	async getEntry(id: string, options?: ReadOptions): Promise<SessionEntry | undefined> {
		const resident = this.byId.get(id);
		const trimmed = resident === undefined && this.mirrorTrimmed && this.sessionFile !== undefined;
		const history = trimmed ? this._historySnapshot(undefined, this.fullEntryCount) : undefined;
		if (resident === undefined && history === undefined) return undefined;
		return this._read(options, async (reader) => {
			const entry = resident ?? (await history?.(reader))?.find((candidate) => candidate.id === id);
			if (entry === undefined) return undefined;
			const [materialized] = await reader.materialize([entry]);
			return materialized;
		});
	}

	/**
	 * Get all direct children of an entry.
	 */
	async getChildren(parentId: string, options?: ReadOptions): Promise<SessionEntry[]> {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) children.push(entry);
		}
		return this._read(options, (reader) => reader.materialize(children));
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		// A target the mirror trimmed is still in the session file, where its id is recorded.
		if (!this.byId.has(targetId) && !this.trimmedIds.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: generateId(this.idsInUse),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order.
	 * Includes all entry types (messages, compaction, model changes, etc.).
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 */
	async getBranch(fromId?: string, options?: ReadOptions): Promise<SessionEntry[]> {
		// An explicit start the mirror does not hold is looked up in the whole history of a trimmed mirror.
		if (fromId !== undefined && !this.byId.has(fromId) && this.mirrorTrimmed && this.sessionFile) {
			return this._fullBranch(fromId, options);
		}
		const path = this._pathFrom(fromId ?? this.leafId, this.byId);
		return this._read(options, (reader) => reader.materialize(path));
	}

	/**
	 * The path from `fromId` (default: the leaf) to the root over the whole persisted history. `getBranch()`
	 * answers a trimmed mirror from the latest compaction window (senpi#3519); readers that need every entry
	 * of the path, such as a fork's new file or the files a session touched, read it here from the file.
	 */
	async getFullBranch(fromId?: string, options?: ReadOptions): Promise<SessionEntry[]> {
		if (!this.mirrorTrimmed || !this.sessionFile) return this.getBranch(fromId, options);
		return this._fullBranch(fromId ?? this.leafId ?? "", options);
	}

	private _fullBranch(fromId: string, options: ReadOptions | undefined): Promise<SessionEntry[]> {
		const history = this._historySnapshot(undefined, this.fullEntryCount);
		return this._read(options, async (reader) => {
			const byId = new Map<string, SessionEntry>();
			for (const entry of await history(reader)) byId.set(entry.id, entry);
			return reader.materialize(this._pathFrom(fromId, byId));
		});
	}

	/** The token-bearing path from `leafId` to the root, root first; a revisited id ends the walk. */
	private _pathFrom(leafId: string | null, byId: { get(id: string): SessionEntry | undefined }): SessionEntry[] {
		const path: SessionEntry[] = [];
		const visited = new Set<SessionEntry>();
		let current = leafId ? byId.get(leafId) : undefined;
		while (current && !visited.has(current)) {
			visited.add(current);
			path.push(current);
			current = current.parentId ? byId.get(current.parentId) : undefined;
		}
		return path.reverse();
	}

	/** The leaf path in the mirror's token-bearing form, for the writers that only read structure. */
	private _structuralBranch(): SessionEntry[] {
		return this._pathFrom(this.leafId, this.byId);
	}

	/**
	 * The projection of the leaf path over the mirror. Its structure (which entries, ids, roles, settings) is the
	 * projection's; a loaded entry is a skeleton, so only writers that read structure use it.
	 */
	private _structuralProjection(): SessionProjection {
		return projectSession(this._tokenEntries(), this.leafId, undefined, this._structuralBranch()).projection;
	}

	/** The leaf path's projection with its bodies, for a journaled branch move's installed messages (senpi#7775). */
	private _hydratedProjection(): ProjectedSessionEntry[] {
		const hydrated = this._hydrate(this._structuralBranch());
		return projectSession(hydrated, this.leafId, undefined, hydrated).projection.entries;
	}

	/**
	 * `entries` with every loaded skeleton among them filled from its line (senpi#7775), for the synchronous writers that
	 * serialize earlier entries (a rewrite, a durable store's import, a journaled branch move). One pass of the loader keeps
	 * only those entries whole; the result is the caller's and nothing it holds stays in the mirror.
	 */
	private _hydrate<T extends FileEntry>(entries: readonly T[]): T[] {
		const wanted = new Set(entries.filter(isSkeleton).map((entry) => (entry as SessionEntry).id));
		if (wanted.size === 0 || !this.sessionFile) return [...entries];
		const whole = new Map<string, FileEntry>();
		const pages = pagerFor(this.sessionFile, { fold: false, form: "stub", keep: wanted });
		for (const entry of loadEntriesFromFile(this.sessionFile, false, pages)) {
			if (entry.type !== "session" && wanted.has(entry.id) && !isSkeleton(entry))
				whole.set(entry.id, this.callKeys.strip(entry));
		}
		return entries.map((entry) => {
			const line = entry.type === "session" ? undefined : whole.get(entry.id);
			const token = skeletonLine(entry)?.token;
			return line === undefined || token === undefined ? entry : overlaySkeleton(entry, line, token);
		});
	}

	/** A journaled flow message with its resident strings resolved; a loaded entry's skeleton stays one (see below). */
	private _flowMessage<T>(message: T): T {
		if (message === undefined) return message;
		// A flow message from the loaded base is never one of this epoch's compact messages, so the lane drops it
		// (compact-transcript-flows.ts); only messages appended since, whose strings are resident, reach a client.
		return this.residentStore.materialize(message, () => undefined);
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	async buildContextEntries(options?: ReadOptions): Promise<SessionEntry[]> {
		const path = this._structuralBranch();
		return contextEntriesOfPath(await this._read(options, (reader) => reader.materialize(path)));
	}

	/**
	 * Build the canonical session projection (context edits, compaction boundary) from the current
	 * leaf. The leaf path is read with its bodies first and projected after, like buildSessionContext().
	 */
	async buildSessionProjection(options?: ReadOptions): Promise<SessionProjection> {
		return (await this._projectCurrent(options)).projection;
	}

	/** The current leaf's path, read with its bodies (senpi#3968), then projected: the projection never sees a token. */
	private async _projectCurrent(options: ReadOptions | undefined): Promise<ReturnType<typeof projectSession>> {
		const path = this._structuralBranch();
		const leafId = this.leafId;
		const materialized = await this._read(options, (reader) => reader.materialize(path));
		return projectSession(materialized, leafId, undefined, materialized);
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf.
	 */
	async buildSessionContext(options?: ReadOptions): Promise<SessionContext> {
		const { projection, settings } = await this._projectCurrent(options);
		const { thinkingLevel, thinkingSelection, model, configurationUpdate } = settings;
		return { messages: projection.messages, thinkingLevel, thinkingSelection, model, configurationUpdate };
	}

	hasContextMessages(): boolean {
		return this.hasBranchEntry(
			(entry) =>
				entry.type === "message" ||
				entry.type === "custom_message" ||
				entry.type === "compaction" ||
				(entry.type === "branch_summary" && Boolean(entry.summary)),
		);
	}

	hasThinkingLevelChanges(): boolean {
		return this.hasBranchEntry((entry) => entry.type === "thinking_level_change");
	}

	countCompactions(): number {
		let count = 0;
		for (const entry of this.fileEntries) {
			if (entry.type === "compaction") count++;
		}
		return count;
	}

	private hasBranchEntry(predicate: (entry: SessionEntry) => boolean): boolean {
		let current = this.leafId ? this.byId.get(this.leafId) : undefined;
		const visited = new Set<SessionEntry>();
		while (current && !visited.has(current)) {
			if (predicate(current)) return true;
			visited.add(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		return false;
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? this.residentStore.materialize(h as SessionHeader) : null;
	}

	/**
	 * Get all session entries (excludes header), in append order, with their bodies (senpi#3968).
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 *
	 * The array is the history as of the call and is the caller's. Prefer `entries()` for anything that does not
	 * need every body at once: this holds every body of the session until the caller lets go of it.
	 */
	async getEntries(options?: ReadOptions): Promise<SessionEntry[]> {
		const history = this._historySnapshot(undefined, this.fullEntryCount);
		return this._read(options, async (reader) => reader.materialize(await history(reader)));
	}

	/**
	 * Streams entries with their bodies, one at a time (senpi#3968): the whole history in append order, or the path from
	 * the root to `branch`. The entries are those of the history as of the call; one file handle and one entry's bodies
	 * are held at a time. `return()` (a `break`) releases the handle early; after `dispose()`, `next()` rejects with
	 * `SessionDisposedError`.
	 */
	entries(options: EntriesOptions = {}): AsyncIterableIterator<SessionEntry> {
		return this._streamEntries(this._historySnapshot(options.branch, this.fullEntryCount), options.signal);
	}

	/**
	 * The whole history of a session whose file was not written yet (the header waits for the first answer), or undefined
	 * once the file exists. Such a session never loaded anything from disk, so it holds every body in memory: this reads
	 * nothing (senpi#3968). For the RPC state projection, which runs inside ordered output frames; other readers await.
	 */
	getUnwrittenEntries(): SessionEntry[] | undefined {
		if (this.flushed) return undefined;
		return this._tokenEntries().map((entry) => {
			const materialized = this.residentStore.materialize(entry, () => {
				throw new Error(`Entry ${entry.id} of an unwritten session holds a string that is not in memory (senpi#3968)`);
			});
			this._bindMessagePositions([materialized]);
			return materialized;
		});
	}

	/** Returns the maintained non-header entry count without loading or materializing history. */
	getEntryCount(): number {
		return this.fullEntryCount;
	}

	/**
	 * Folds the whole history (every branch, append order, like `getEntries()`) without keeping a full-history view
	 * (senpi#2537): the history is read once per load, one entry at a time, and later calls fold only the entries appended
	 * since, without IO. For per-turn readers that need the latest or the since-last of something; see `HistoryReducer`
	 * for the reducer contract.
	 */
	reduceHistory<S>(reducer: HistoryReducer<S>, options?: ReadOptions): Promise<S> {
		return this.historyReductions.reduce(reducer, options?.signal);
	}

	/**
	 * `reduceHistory`'s state for a reducer an awaited `reduceHistory` already folded over this history, extended by the
	 * entries appended since, without IO; undefined when it would have to read the file (never folded, history replaced).
	 * For the session's own synchronous readers that prime their reducers when the session is created.
	 */
	peekHistory<S>(reducer: HistoryReducer<S>): S | undefined {
		return this.historyReductions.peek(reducer);
	}

	/** Folds the reducers `peekHistory` cannot answer yet in one pass over the history, so each answers without IO after. */
	primeHistory<T extends readonly unknown[]>(
		reducers: { readonly [K in keyof T]: HistoryReducer<T[K]> },
		options?: ReadOptions,
	): Promise<void> {
		return this.historyReductions.prime(reducers, options?.signal);
	}

	private _appendedSince(count: number): SessionEntry[] | undefined {
		if (count < this.verbatimFromCount) return undefined;
		const wanted = this.fullEntryCount - count;
		const appended: SessionEntry[] = [];
		let missing = false;
		for (let index = this.fileEntries.length - 1; index >= 0 && appended.length < wanted; index--) {
			const entry = this.fileEntries[index]!;
			if (entry.type === "session") break;
			appended.push(
				this.residentStore.materialize(entry, () => {
					missing = true;
					return undefined;
				}),
			);
		}
		if (missing || appended.length < wanted) return undefined;
		appended.reverse();
		this._bindMessagePositions(appended);
		return appended;
	}

	/**
	 * The token-bearing entries a read answers with, taken as of the call: the whole history (its first `count` entries)
	 * or the path from the root to `branch` over it. Resolving it reads the file only when a trimmed mirror's whole history
	 * is not held; every page index it may meet is handed to the reader first.
	 */
	private _historySnapshot(
		branch: string | undefined,
		count: number,
		keep = true,
	): (reader: SessionBodyReader) => Promise<readonly SessionEntry[]> {
		const held = this._heldHistory();
		const sessionFile = this.sessionFile;
		const source = this.fileEntries;
		const length = source.length;
		const pick = (history: readonly SessionEntry[]): readonly SessionEntry[] => {
			const asOfCall = history.length > count ? history.slice(0, count) : history;
			if (branch === undefined) return asOfCall;
			const byId = new Map<string, SessionEntry>();
			for (const entry of asOfCall) byId.set(entry.id, entry);
			return this._pathFrom(branch, byId);
		};
		if (held !== undefined || sessionFile === undefined) {
			const history = held ?? this._tokenEntries();
			return async () => pick(history);
		}
		return async (reader) => {
			// A reload for a read, not a load of the session: the synchronous folds already hold this history.
			const pages = pagerFor(sessionFile, { fold: false, form: "stub" });
			reader.include(pages);
			const loaded = await reader.guard(sessionEntryLoader(sessionFile, new EventLoopSlicer(), false, pages));
			// Read only to answer this and later whole-history reads, which fill every entry from its line: stubs suffice.
			const history = loaded
				.filter((entry): entry is SessionEntry => entry.type !== "session")
				.map((entry) => (isSkeleton(entry) ? entry : this.callKeys.strip(entry)));
			// Kept for the next full-history read only when it is the history of the mirror as it still is, and holds no
			// body (a file below the current version is parsed whole). A fold keeps nothing (senpi#2537): its later calls
			// fold only the appended entries.
			if (keep && pages.paging && this.fileEntries === source && source.length === length && this.mirrorTrimmed) {
				this.pagedHistory = { source, length, entries: history, pages };
			}
			return pick(history);
		};
	}

	/** The whole history as held without IO, token-bearing; undefined when a trimmed mirror's must be read from the file. */
	private _heldHistory(): readonly SessionEntry[] | undefined {
		if (!this.mirrorTrimmed || !this.sessionFile) return this._tokenEntries();
		const held = this.pagedHistory;
		if (held === null || held.source !== this.fileEntries || held.length > this.fileEntries.length) return undefined;
		const tail = this.fileEntries.slice(held.length).filter((entry): entry is SessionEntry => entry.type !== "session");
		return [...held.entries, ...tail];
	}

	/** The snapshot's entries with their bodies, one at a time, through one reader (senpi#3968). */
	private async *_streamEntries(
		snapshot: (reader: SessionBodyReader) => Promise<readonly SessionEntry[]>,
		signal: AbortSignal | undefined,
	): AsyncGenerator<SessionEntry, void, undefined> {
		const reader = this._openReader(signal);
		try {
			for (const entry of await snapshot(reader)) {
				const [materialized] = await reader.materialize([entry]);
				if (materialized !== undefined) yield materialized;
			}
			reader.guardSync();
		} finally {
			this._closeReader(reader);
		}
	}

	/** One awaited read: a reader over the indexes the session's entries may name, closed when `read` settles. */
	private async _read<T>(options: ReadOptions | undefined, read: (reader: SessionBodyReader) => Promise<T>): Promise<T> {
		const reader = this._openReader(options?.signal);
		try {
			return await read(reader);
		} finally {
			this._closeReader(reader);
		}
	}

	private _openReader(signal: AbortSignal | undefined): SessionBodyReader {
		const sessionFile = this.sessionFile;
		const pagers = [this.pages, this.pagedHistory?.pages].filter((pages) => pages !== undefined);
		const reader = new SessionBodyReader(
			{
				residentStore: this.residentStore,
				pagers,
				recover: async (ids, readSignal) => {
					const found = new Map<string, SessionEntry>();
					if (sessionFile === undefined) return found;
					for (const entry of await sessionEntryLoader(sessionFile, new EventLoopSlicer())) {
						readSignal.throwIfAborted();
						if (entry.type !== "session" && ids.has(entry.id)) found.set(entry.id, this.callKeys.strip(entry));
					}
					return found;
				},
				strip: (entry) => this.callKeys.strip(entry),
				bind: (entry) => this._bindMessagePositions([entry]),
			},
			signal === undefined ? this.disposal.signal : AbortSignal.any([this.disposal.signal, signal]),
		);
		this.liveReaders.add(reader);
		return reader;
	}

	private _closeReader(reader: SessionBodyReader): void {
		this.liveReaders.delete(reader);
		void reader.close();
	}

	/**
	 * Drops the session's structural memos: the token-bearing entry list and a trimmed mirror's whole history. They hold
	 * no paged body (senpi#3968), but a trimmed mirror's whole history costs memory per entry of the file, so it goes when
	 * the session settles idle; the next full-history read takes it from the file again.
	 */
	dropMaterializedCaches(): void {
		this.compactEntriesCache = null;
		this.pagedHistory = null;
	}

	/** Whether a trimmed mirror's whole history is held. */
	holdsMaterializedHistory(): boolean {
		return this.pagedHistory !== null;
	}

	private _bindMessagePositions(entries: readonly SessionEntry[]): void {
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const order = this.entryOrdersById.get(entry.id);
			if (order !== undefined) this.messageEntryPositions.set(entry.message, { entryId: entry.id, order });
		}
	}

	/** The mirror's entries without its header, token-bearing (senpi#3968). */
	private _tokenEntries(): SessionEntry[] {
		if (this.compactEntriesCache?.mutation !== this.mutationCount) {
			this.compactEntriesCache = {
				mutation: this.mutationCount,
				entries: this.fileEntries.filter((e): e is SessionEntry => e.type !== "session"),
			};
		}
		return this.compactEntriesCache.entries;
	}

	/**
	 * Get the session as a tree structure, with every entry's bodies.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	async getTree(options?: ReadOptions): Promise<SessionTreeNode[]> {
		const entries = await this.getEntries(options);
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		// A file with duplicated entry ids (#1247) lists one id more than once. The first occurrence owns
		// the id here (node, label and parent edge); attaching later ones would multiply every subtree.
		for (const entry of entries) {
			if (nodeMap.has(entry.id)) continue;
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (node.entry !== entry) continue;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		this._loadFullMirrorFor(branchFromId);
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const from = this.transcriptJournal && this._structuralProjection().entries;
		this.leafId = branchFromId;
		this.mutationCount++;
		this.transcriptJournal?.record({ kind: "leaf", leafId: branchFromId, ...this._branchFlow(from) });
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		const from = this.transcriptJournal && this._structuralProjection().entries;
		this.leafId = null;
		this.mutationCount++;
		this.transcriptJournal?.record({ kind: "leaf", leafId: null, ...this._branchFlow(from) });
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		if (branchFromId !== null) this._loadFullMirrorFor(branchFromId);
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const fromId = this.leafId ?? "root";
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.idsInUse),
			parentId: branchFromId,
			timestamp: new Date().toISOString(),
			fromId,
			summary,
			details,
			usage,
			fromHook,
		};
		const from = this.transcriptJournal && this._structuralProjection().entries;
		this._appendEntry(entry, undefined, undefined, () => this._branchFlow(from).flow);
		return entry.id;
	}

	/** The messages a leaf move took off and put on the active path, when a consumer journals the transcript. */
	private _branchFlow(from: readonly ProjectedSessionEntry[] | undefined): { flow?: TranscriptFlow } {
		if (!from) return {};
		const flow = branchFlow(from, this._hydratedProjection());
		if (flow.kind !== "branch") return { flow };
		return {
			flow: {
				...flow,
				installed: flow.installed.map(({ id, message }) => ({ id, message: this._flowMessage(message) })),
			},
		};
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting. The path is read with its bodies first
	 * (senpi#3968); the session switches to the new file once that read finishes.
	 */
	async createBranchedSession(leafId: string, options?: ReadOptions): Promise<string | undefined> {
		this._assertSettlementMirrorWritable();
		const previousSessionFile = this.sessionFile;
		const path = await this.getFullBranch(leafId, options);
		this._assertSettlementMirrorWritable();
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}
		this.transcriptFile.reset();
		this.transcriptBytes = new WeakMap();

		// Filter out LabelEntry from path - we'll recreate them from the resolved map.
		// Because labels are real tree entries, later entries can be children of labels;
		// removing labels requires re-chaining the retained path to avoid orphaned subtrees.
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			this.callKeys.retain(entry);
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			pathWithoutLabels.push(
				entry.type === "compaction"
					? {
							...entry,
							parentId: pathParentId,
							firstKeptEntryId:
								entry.firstKeptEntryId === entry.id
									? entry.id
									: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
						}
					: { ...entry, parentId: pathParentId },
			);
			pathParentId = entry.id;
		}

		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getHomeSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			engineVersion: engineBuildIdentity().text,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
		};

		// Collect labels for entries in the path
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		if (this.persist) {
			// Build label entries
			const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
			let parentId = lastEntryId;
			const labelEntries: LabelEntry[] = [];
			for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
				const labelEntry: LabelEntry = {
					type: "label",
					id: generateId(new Set(pathEntryIds)),
					parentId,
					timestamp: labelTimestamp,
					targetId,
					label,
				};
				pathEntryIds.add(labelEntry.id);
				labelEntries.push(labelEntry);
				parentId = labelEntry.id;
			}

			reserveSessionWrite(newSessionFile);
			// The path was read with its bodies before the store is cleared: re-externalizing tokenized entries after
			// clear() would bake sentinel tokens into the new branched JSONL.
			const branchedEntries = [...pathWithoutLabels, ...labelEntries];
			const previousBlobsDir = this.residentStore.resolvedBlobsDir();
			this.residentStore.clear();
			if (previousBlobsDir) {
				this._removeBlobsDir(previousBlobsDir);
			}
			this.mirrorTrimmed = false;
			this.trimmedIds.clear();
			// The branch is a new session: the original's binding never takes its writes (it is imported on a durable open).
			this.durable = undefined;
			this.sessionId = newSessionId;
			this.moveToHomeSessionDir();
			this.sessionFile = newSessionFile;
			this.fileEntries = [header, ...branchedEntries.map((entry) => this.residentStore.externalize(entry))];
			this._buildIndex();
			this.historyGeneration++;
			this.mutationCount++;

			// Use the same rule as _persist(): write now if the branched path already
			// has a conversation, otherwise let _persist() create the file later.
			if (this._hasConversation()) {
				this._rewriteFile();
				this.flushed = true;
			} else {
				this.flushed = false;
			}
			this._journalReplace();

			return newSessionFile;
		}

		// In-memory mode: replace current session with the path + labels
		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		const branchedEntries = [...pathWithoutLabels, ...labelEntries];
		this.residentStore.clear();
		this.fileEntries = [header, ...branchedEntries.map((entry) => this.residentStore.externalize(entry))];
		this.sessionId = newSessionId;
		this._buildIndex();
		this.historyGeneration++;
		this.mutationCount++;
		this._journalReplace();
		return undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.senpi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		return new SessionManager(cwd, dir, undefined, true, options);
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 * @param options Applied only when this open CREATES the session (the path does not exist
	 * yet, or exists and is empty). An existing session file keeps the id in its header.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string, options?: NewSessionOptions): SessionManager {
		const resolvedPath = resolvePath(path);
		reserveSessionWrite(resolvedPath);
		const discovery = discoverOpenHeader(resolvedPath, cwdOverride);
		// The bounded scan is only a discovery optimization. A full load remains
		// authoritative for legacy files with very large headers or prefixes.
		const preloadedFileEntries = discovery.needsFullLoad
			? loadEntriesFromFile(resolvedPath, compactUpdatesEnabled(), pagerFor(resolvedPath))
			: undefined;
		const header = discovery.header ?? headerOf(preloadedFileEntries);
		const { cwd, dir } = openLocation(resolvedPath, sessionDir, cwdOverride, header);
		return new SessionManager(cwd, dir, resolvedPath, true, options, preloadedFileEntries);
	}

	/**
	 * `open` for a process whose event loop serves other sessions (the multi-session RPC host):
	 * the transcript is parsed and externalized in slices that yield, so opening a large
	 * session never holds every other session's requests (senpi#3518).
	 */
	static async openAsync(
		path: string,
		sessionDir?: string,
		cwdOverride?: string,
		options?: NewSessionOptions,
		slicer: EventLoopSlicer = new EventLoopSlicer(),
	): Promise<SessionManager> {
		const resolvedPath = resolvePath(path);
		reserveSessionWrite(resolvedPath);
		const discovery = discoverOpenHeader(resolvedPath, cwdOverride);
		const preloadedFileEntries = discovery.needsFullLoad
			? await loadEntriesFromFileAsync(resolvedPath, slicer, compactUpdatesEnabled(), pagerFor(resolvedPath))
			: undefined;
		const header = discovery.header ?? headerOf(preloadedFileEntries);
		const { cwd, dir } = openLocation(resolvedPath, sessionDir, cwdOverride, header);
		const manager = new SessionManager(cwd, dir, resolvedPath, true, options, DEFERRED_FILE_LOAD);
		try {
			await manager._setSessionFileAsync(resolvedPath, preloadedFileEntries, options, slicer);
		} catch (error) {
			manager.dispose();
			throw error;
		}
		return manager;
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.senpi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const mostRecent = SessionManager.recentSessionFile(cwd, sessionDir);
		if (mostRecent) {
			return new SessionManager(cwd, dir, mostRecent, true);
		}
		return new SessionManager(cwd, dir, undefined, true);
	}

	/** The file `continueRecent` would open, found without loading it (loading can migrate and rewrite the file). */
	static recentSessionFile(cwd: string, sessionDir?: string): string | null {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		return findMostRecentSession(dir, filterCwd ? cwd : undefined);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		const manager = new SessionManager(cwd, "", undefined, false, options, entries);
		manager.explicitMemory = options?.persistence === "none";
		return manager;
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): SessionManager {
		const resolvedSourcePath = resolvePath(sourcePath);
		const resolvedTargetCwd = resolvePath(targetCwd);
		const source = readForkSource(resolvedSourcePath);
		if (source.kind === "empty") {
			throw new Error(`Cannot fork: source session file is empty or has no readable entries: ${resolvedSourcePath}`);
		}
		if (source.kind === "not-a-session") {
			throw new Error(
				`Cannot fork: source file is not a session file (no entry has a session header or a session entry shape): ${resolvedSourcePath}`,
			);
		}
		const sourceEntries = source.entries;

		// Validate the id before creating anything (senpi#5930): the check used to run after the folder was
		// created, so a trailing-separator id left an empty folder behind.
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		// Create new session file with new ID but forked content
		const newSessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);

		// Write new header pointing to source as parent, with updated cwd
		const newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			engineVersion: engineBuildIdentity().text,
			id: newSessionId,
			timestamp,
			cwd: resolvedTargetCwd,
			parentSession: resolvedSourcePath,
		};
		reserveSessionWrite(newSessionFile);
		writeFileSync(newSessionFile, `${JSON.stringify(newHeader)}\n`, { flag: "wx" });

		// Copy all non-header entries from source
		for (const entry of sourceEntries) {
			if (entry.type !== "session") {
				appendFileSync(newSessionFile, `${JSON.stringify(entry)}\n`);
			}
		}

		return new SessionManager(resolvedTargetCwd, dir, newSessionFile, true);
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const matchesCwd = sessionCwdMatcher(resolvePath(cwd));

		try {
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				if (header?.id !== id) continue;
				if (filterCwd && !matchesCwd(getSessionHeaderCwd(header))) continue;
				return path;
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.senpi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const matchesCwd = sessionCwdMatcher(resolvePath(cwd));
		const includeSession = (session: SessionInfo) => !filterCwd || matchesCwd(session.cwd);
		const progress: SessionListProgress | undefined = onProgress
			? (loaded, total, partialSessions) => onProgress(loaded, total, partialSessions?.filter(includeSession))
			: undefined;
		const sessions = (await listSessionsFromDir(dir, progress, signal)).filter(includeSession);
		if (filterCwd) return sortSessionInfos(sessions);
		const listed = new Set(sessions.flatMap((session) => [session.path, session.id]));
		const shared = await listSharedStoreSessions(
			(session) => matchesCwd(session.cwd) && !listed.has(session.path) && !listed.has(session.id),
			signal,
		);
		return sortSessionInfos([...sessions, ...shared]);
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const customSessionDir =
			typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		abortSignal?.throwIfAborted();
		if (customSessionDir) {
			return sortSessionInfos(await listSessionsFromDir(customSessionDir, progress, abortSignal));
		}

		const sessionsDir = getSessionsDir();

		try {
			const entries = existsSync(sessionsDir) ? await readdir(sessionsDir, { withFileTypes: true }) : [];
			const projectDirs = entries
				.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
				.map((entry) => join(sessionsDir, entry.name));
			const storeDirs = new Set((await sharedSessionStoreDirs()).filter((dir) => !projectDirs.includes(dir)));
			const dirs = [...projectDirs, ...storeDirs];

			// Count total files first for accurate progress
			let totalFiles = 0;
			const dirFiles: string[][] = [];
			for (const dir of dirs) {
				try {
					const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
					dirFiles.push(files.map((f) => join(dir, f)));
					totalFiles += files.length;
				} catch {
					dirFiles.push([]);
				}
			}

			// Process each directory through its own summary index, with progress over all files
			let loaded = 0;
			const partialSessions: SessionInfo[] = [];
			const onLoaded = (info: SessionInfo | null): void => {
				loaded++;
				if (info) partialSessions.push(info);
				const publish = loaded === 1 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles;
				progress?.(loaded, totalFiles, publish ? sortSessionInfos([...partialSessions]) : undefined);
			};
			const sessions: SessionInfo[] = [];
			const ownIds = new Set<string>();
			for (const [index, dir] of dirs.entries()) {
				const fromStore = storeDirs.has(dir);
				const summaryDir = fromStore ? sharedStoreSummaryDir(dir) : undefined;
				const listed = await listSessionFilesInDir(dir, dirFiles[index] ?? [], onLoaded, abortSignal, summaryDir);
				// A store's copy of one of this agent dir's own sessions (same header id) is listed once, as the original.
				for (const session of listed) {
					if (!fromStore) ownIds.add(session.id);
					else if (ownIds.has(session.id)) continue;
					sessions.push(session);
				}
			}

			return sortSessionInfos(sessions);
		} catch {
			abortSignal?.throwIfAborted();
			return [];
		}
	}
}

guardAsyncReads(SessionManager.prototype, [
	"getLeafEntry",
	"getEntry",
	"getChildren",
	"getBranch",
	"getFullBranch",
	"buildContextEntries",
	"buildSessionProjection",
	"buildSessionContext",
	"getEntries",
	"reduceHistory",
	"getTree",
]);
