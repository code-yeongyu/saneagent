import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	LEGACY_PROVIDER_IDS,
	normalizeModelRef,
	normalizeProviderId,
	readByProviderId,
	type Transport,
} from "@earendil-works/pi-ai";
import { SENPI_DEFAULT_RETRY_PROFILE } from "@earendil-works/pi-ai/utils/retry-profile/profiles";
import type {
	RetryPolicyProfile,
	RetryStagePolicy,
	RetryTieredHintStrategy,
} from "@earendil-works/pi-ai/utils/retry-profile/types";
import type {
	TuiMode as RendererTuiMode,
	ScrollViewScrollbar,
	TerminalCapabilities,
	WheelScrollLines,
} from "@earendil-works/pi-tui";
import { createHash, randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join, relative } from "path";
import lockfile from "proper-lockfile";
import { isDeepStrictEqual } from "util";
import { assertSettingsWriteAllowedInTests, getAgentDir } from "../config.ts";
import { resolveProjectSettingsDirectory, resolveProjectSettingsSource } from "./trust-gated-content.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { envValue } from "./brand.ts";
import type { CompactionModelSelector, CompactionSettings } from "./compaction-settings-access.ts";
import {
	compactionEnabled,
	compactionKeepRecentTokens,
	compactionReserveTokens,
} from "./compaction-settings-access.ts";
import { type ResolvedCompactionSettings, resolveCompactionSettings } from "./compaction-settings-resolver.ts";
import type { ContextFileLimits } from "./context-files.ts";
import { type InstructionScope, type InstructionScopeSettings, resolveInstructionScope } from "./instruction-scope.ts";
import {
	MAX_ENGINE_TURNS_PER_RESUME_WINDOW,
	MAX_ENGINE_TURNS_PER_USER_INPUT,
	MAX_TOOL_FREE_ENGINE_TURNS_PER_WINDOW,
} from "./engine-turn-limit.ts";
import { type HeldFileLock, lockWithLossHandling } from "./file-lock.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";
import {
	CredentialStoreBusyError,
	FILE_STORAGE_LOCK_OPTIONS,
	FILE_STORAGE_LOCK_RETRY_BUDGET_MS,
	FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
	FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS,
	FILE_STORAGE_SYNC_LOCK_BUDGET_MS,
	isLockError,
} from "./lockfile-policy.ts";
import {
	type FallbackCircuitSettings,
	type ResolvedFallbackCircuitSettings,
	resolveFallbackCircuitSettings,
} from "./retry-fallback/circuit.ts";
import type { RetryPolicyOverride } from "./retry-fallback/profile-override.ts";
import { validateRetryProviderOverrides } from "./retry-fallback/profile-override.ts";
import {
	type FallbackRevertPolicy,
	type ResolvedHintPolicySettings,
	type ResolvedRetryFallbackSettings,
	type RetrySettings as RetrySettingsConfig,
	resolveAbortServerSideFallback,
	resolveHintPolicySettings,
	resolveRetryFallbackSettings,
} from "./retry-fallback/settings.ts";
import {
	executableSettingPathsIn,
	readSavedProjectTrust,
	savedProjectTrusted,
	withoutSettingPaths,
} from "./project-executable-settings.ts";
import { ProjectTrustFolder } from "./project-trust-folder.ts";
import type { ProjectTrustDecision } from "./trust-manager.ts";
import { parseSettingsJson } from "./settings-json.ts";
import { withoutOverride } from "./settings-overrides.ts";
import { misplacedSettingsKeyWarnings } from "./settings-misplaced-keys.ts";
import { dropInvalidResourceLists } from "./settings-resource-lists.ts";
import { removeRetiredSettingsKeys, writeRawScopedSettings } from "./settings-retired-keys.ts";
import { exists, type FolderProbe, runSync, type Walk } from "./trust-walk.ts";
import {
	ASK_USER_DEFAULT_TIMEOUT_MINUTES,
	ASK_USER_MAX_TIMEOUT_MINUTES,
	ASK_USER_MIN_TIMEOUT_MINUTES,
	type AskUserSettings,
	type HandoffHintSettings,
	type ImageSettings,
	JOB_WIDGETS_DEFAULT_AUTHOR_AFTER_MS,
	type JobWidgetsSettings,
	type LookAtSettings,
	type MarkdownSettings,
	type MermaidRenderingMode,
	type OpenAISettings,
	type PromptCacheKeepAliveSettings,
	type PromptCacheSettings,
	type ProviderConcurrencySettings,
	type ThinkingBudgetsSettings,
	type TodoFirstTurnPlan,
	type TodoSettings,
} from "./settings-shapes.ts";
import {
	logStateError,
	migrateSettingsState,
	parseStateSettings,
	readSettingsState,
	STATE_KEYS,
} from "./settings-state.ts";
import {
	type BranchSummarySettings,
	isTerminalMouseMode,
	type TerminalMouseMode,
	type TerminalSettings,
} from "./terminal-settings.ts";

// `CompactionSettings` (now including `modelOverrides`), `CompactionModelOverride`,
// `RetrySettings` and the rest of the public settings shapes live in their own modules;
// this re-export keeps every existing importer's path working.
export type * from "./settings-public-types.ts";

export const DEFAULT_STREAM_START_TIMEOUT_MS = 300_000;
export const DEFAULT_PROVIDER_STREAM_RETRY_TIMEOUT_MS = 30_000;
/**
 * How long keep-alive bytes alone may hold a provider request without content (senpi#4608). Longer than any
 * first-token latency observed through relays (a few minutes) and than Anthropic's 10-minute ceiling for a
 * non-streaming request, well short of the 60-minute turn inactivity lease.
 */
const DEFAULT_STREAM_KEEP_ALIVE_TIMEOUT_MS = 900_000;
/**
 * How long a provider request may receive no bytes at all on a route that sends keep-alives while the model thinks
 * (senpi#4608). About the 70 s WebSockets get from their ping liveness (senpi#1652).
 */
const DEFAULT_TRANSPORT_SILENCE_TIMEOUT_MS = 60_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Warn threshold for a single `session_shutdown` extension handler. */
export const DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS = 2_000;
/**
 * Hard cap for a single `session_shutdown` extension handler. Higher than the
 * 2s warning because several extensions persist durable state at shutdown; a
 * hung handler still must not hold quit/reload/new/resume hostage.
 */
export const DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS = 10_000;
/**
 * Total wait across every `session_shutdown` handler when the process quits (senpi#3711). Above the OmO memory
 * extension's own 1500 ms shutdown drain, whose first step flushes the memory journal.
 */
export const DEFAULT_SESSION_SHUTDOWN_QUIT_BUDGET_MS = 2_000;
/** Warn threshold for one handler of an agent lifecycle event the session awaits before persisting (senpi#3650). */
export const DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS = 60_000;
/**
 * Hard cap for one such handler. Above the 15 min summarization budget a blocking compaction in a `message_end`
 * handler may legitimately use; past it the host stops waiting so the turn is persisted and queued input delivered.
 */
export const DEFAULT_EXTENSION_EVENT_HANDLER_TIMEOUT_MS = 1_200_000;

export type TuiMode = RendererTuiMode;
export type FullscreenExitOutput = "transcript" | "resume-hint";

/**
 * Service tier remembered per model for `/fast`. "auto" is an explicit opt-out of an
 * inherited priority tier. Ultrafast is an explicit selection, not a remembered tier:
 * a stored "ultrafast" is dropped on read and never sent.
 */
export type ModelServiceTier = "auto" | "flex" | "priority";

const THINKING_LEVEL_VALUES: ReadonlySet<string> = new Set<ThinkingLevel>([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

const MODEL_SERVICE_TIER_VALUES: ReadonlySet<string> = new Set<ModelServiceTier>(["auto", "flex", "priority"]);

/** Opaque per-model memory key. Ids may contain `/` and `:`, so keys are never split back apart. */
function modelMemoryKey(provider: string, modelId: string): string {
	return `${provider}/${modelId}`;
}

function readModelMemoryEntry(map: unknown, key: string, allowed: ReadonlySet<string>): string | undefined {
	if (typeof map !== "object" || map === null || Array.isArray(map)) return undefined;
	const value = (map as Record<string, unknown>)[key];
	return typeof value === "string" && allowed.has(value) ? value : undefined;
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean; // default: true
	offRecommendedModel?: boolean; // default: false
}

export type DefaultProjectTrust = "ask" | "always" | "never";
/** true hides all startup output, "header" keeps only the startup header. */
export type QuietStartup = boolean | "header";

export type TransportSetting = Transport;

/**
 * Package source for npm/git packages.
 * - String form: load all resources from the package
 * - Object form: filter which resources to load
 * - autoload=false: start empty and only apply explicit resource patterns
 */
export type PackageSource =
	| string
	| {
			source: string;
			autoload?: boolean;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
			hooks?: string[];
	  };

export interface Settings {
	providers?: Record<string, ProviderConcurrencySettings>;
	lastChangelogVersion?: string;
	changelogSeen?: Record<string, string>;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Record<string, ThinkingLevel>; // `${provider}/${id}` -> effective thinking level for that model
	modelLastOnThinkingLevels?: Record<string, ThinkingLevel>; // `${provider}/${id}` -> last non-off thinking level
	modelServiceTiers?: Record<string, ModelServiceTier>; // `${provider}/${id}` -> last service tier set for that model
	transport?: TransportSetting; // default: "auto"
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	compaction?: CompactionSettings & { model?: string };
	contextFiles?: ContextFileLimits & InstructionScopeSettings;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettingsConfig;
	fallback?: FallbackCircuitSettings;
	hideThinkingBlock?: boolean;
	smoothStreaming?: boolean; // default: true
	smoothStreamingFps?: number; // default: 60, clamped to 30-120 when read
	showCacheMissNotices?: boolean; // default: false - show prompt-cache miss and compaction cost notices
	externalEditor?: string; // Command for Ctrl+G external editor; takes precedence over VISUAL/EDITOR
	shellPath?: string; // Custom shell path (e.g., for Cygwin users on Windows); supports leading ~ expansion
	quietStartup?: QuietStartup; // default: false
	tips?: boolean; // default: true
	reducedMotion?: boolean; // default: false - keep decorative TUI indicators static
	tipsHistory?: Record<string, number>; // tipId -> epoch ms last shown
	defaultProjectTrust?: DefaultProjectTrust; // default: "ask"; global setting only
	shellCommandPrefix?: string; // Prefix prepended to every bash command (e.g., "shopt -s expand_aliases" for alias support)
	tools?: { bash?: { redactSecretsInOutput?: boolean } }; // default: false; output only
	credentialProxy?: { credentials?: unknown[] }; // global setting only; validated by core/credential-proxy/declarations.ts
	npmCommand?: string[]; // Command used for npm package lookup/install operations, argv-style (e.g., ["mise", "exec", "node@20", "--", "npm"])
	collapseChangelog?: boolean; // Show condensed changelog after update (use /changelog for full)
	enableInstallTelemetry?: boolean; // default: true - anonymous version/update ping after changelog-detected updates
	enableAnalytics?: boolean; // default: false - opt-in analytics data sharing
	enableSessionShare?: boolean; // default: true - false removes /share (global or project setting)
	trackingId?: string; // analytics tracking identifier, generated when analytics is enabled
	deviceId?: string; // stable UUID of this installation, created when a login first needs it; global setting only
	packages?: PackageSource[]; // Array of npm/git package sources (string or object with filtering)
	enabledBuiltinExtensions?: string[]; // Optional allowlist of builtin extension ids to load (default: all)
	disabledBuiltinExtensions?: string[]; // Builtin extension ids to skip loading
	extensions?: string[]; // Array of local extension file paths or directories
	skills?: string[]; // Array of local skill file paths or directories
	prompts?: string[]; // Array of local prompt template paths or directories
	themes?: string[]; // Array of local theme file paths or directories
	hooks?: string[];
	enableSkillCommands?: boolean; // default: true - register skills as /skill:name commands
	terminal?: TerminalSettings;
	promptCache?: PromptCacheSettings;
	handoffHint?: HandoffHintSettings;
	images?: ImageSettings;
	lookAt?: LookAtSettings;
	askUser?: AskUserSettings;
	jobWidgets?: JobWidgetsSettings;
	/** Bounds on turns the engine starts without a user message (senpi#2967). */
	engineTurns?: { maxPerUserInput?: number; maxToolFreePerMinute?: number; maxPerResumeWindow?: number };
	turn_inactivity_ms?: number; // default: 3_600_000, min 60_000, 0 disables; see core/turn-deadline.ts
	turn_max_runtime_ms?: number; // default: 21_600_000, 0 disables
	/** A thread chain (A→B→A…) is refused past `chainCountLimit` hops; unset (the default) means unlimited. No cost limit. */
	threads?: { chainCountLimit?: number };
	todo?: TodoSettings;
	recommendedModels?: string[]; // Preferred default model ids, in priority order
	favoriteModels?: string[]; // Model patterns for Ctrl+P cycling (same format as --models CLI flag)
	enabledModels?: string[]; // Legacy global model narrowing patterns (same format as --models CLI flag)
	defaultTools?: string[]; // Initial tool selection; `+name`/`-name` entries add to or remove from the inherited selection
	doubleEscapeAction?: "fork" | "tree" | "none"; // Action for double-escape with empty editor (default: "tree")
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; // Default filter when opening /tree
	thinkingBudgets?: ThinkingBudgetsSettings; // Custom token budgets for thinking levels
	editorPaddingX?: number; // Horizontal padding for input editor (default: 0)
	outputPad?: 0 | 1; // Horizontal padding for chat message output (default: 1)
	autocompleteMaxVisible?: number; // Max visible items in autocomplete dropdown (default: 5)
	showHardwareCursor?: boolean; // Show terminal cursor while still positioning it for IME
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	sessionDir?: string; // Custom session storage directory (same format as --session-dir CLI flag)
	openai?: OpenAISettings;
	httpProxy?: string; // Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients
	httpIdleTimeoutMs?: number; // HTTP header/body idle timeout in milliseconds; 0 disables it
	websocketConnectTimeoutMs?: number; // WebSocket connect/open handshake timeout in milliseconds; 0 disables it
	sessionShutdownHandlerWarnMs?: number; // Warn when one session_shutdown extension handler runs this long; 0 disables the warning
	sessionShutdownHandlerTimeoutMs?: number; // Abort and skip a session_shutdown extension handler after this long; 0 disables the cap
	sessionShutdownQuitBudgetMs?: number; // Total wait across all session_shutdown handlers on quit; 0 disables the total budget
	extensionEventHandlerWarnMs?: number; // Report an agent lifecycle extension handler still running after this long; 0 disables the warning
	extensionEventHandlerTimeoutMs?: number; // Stop waiting on an agent lifecycle extension handler after this long; 0 disables the cap
	tuiMode?: TuiMode; // default: "regular"
	fullscreenExitOutput?: FullscreenExitOutput; // default: "transcript"; no effect in regular TUI mode
	fullscreenScrollbar?: ScrollViewScrollbar; // default: "auto"; no effect in regular TUI mode
	fullscreenCopyOnSelect?: boolean; // default: true; no effect in regular TUI mode
	fullscreenWheelScrollLines?: WheelScrollLines; // default: "auto"; lines per wheel event, 1-100
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

/** Tools enabled at startup when `defaultTools` does not change them (the fork default includes `grep`). */
export const DEFAULT_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write", "grep"];

function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/**
 * Merge `defaultTools` of two settings layers. A list with plain tool names replaces the inherited
 * one; a list of only `+name`/`-name` entries is appended, so it modifies the inherited selection.
 */
function mergeDefaultTools(base: string[] | undefined, overrides: string[] | undefined): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !Array.isArray(overrides) || !overrides.every(isToolModifier)) return overrides;
	return [...base, ...overrides];
}

/**
 * Resolve a merged `defaultTools` list: plain names replace `DEFAULT_TOOL_NAMES`, then `+name` adds
 * and `-name` removes a tool, in list order.
 */
function resolveDefaultTools(entries: string[]): string[] {
	const plain = entries.filter((entry) => !isToolModifier(entry));
	const tools = plain.length > 0 || entries.length === 0 ? plain : [...DEFAULT_TOOL_NAMES];
	for (const entry of entries) {
		if (!isToolModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
	if (overrides.retry?.fallbackChains !== undefined) {
		merged.retry = {
			...merged.retry,
			fallbackChains: structuredClone(overrides.retry.fallbackChains),
		};
	}
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	return defaultTools === undefined ? merged : { ...merged, defaultTools };
}

function resolveAskUserTimeoutMinutes(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return ASK_USER_DEFAULT_TIMEOUT_MINUTES;
	}
	return Math.min(ASK_USER_MAX_TIMEOUT_MINUTES, Math.max(ASK_USER_MIN_TIMEOUT_MINUTES, Math.floor(value)));
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";
export type SettingsFormat = "jsonc" | "json";
export type SettingsSourceReason = "explicit-jsonc" | "json-only";

export interface SettingsSourceSelection {
	path: string;
	format: SettingsFormat;
	reason: SettingsSourceReason;
	scope: SettingsScope;
}

export type SettingsSourceListener = (source: SettingsSourceSelection) => void;

export { parseSettingsJson };

const SELF_WRITE_TTL_MS = 15_000;
const MAX_SELF_WRITES_PER_PATH = 8;
const selfWritesByPath = new Map<string, Map<string, number>>();
let selfWriteClock: () => number = Date.now;

function recordSelfWrite(absPath: string, content: string): void {
	const now = selfWriteClock();
	const writes = selfWritesByPath.get(absPath) ?? new Map<string, number>();

	for (const [hash, recordedAt] of writes) {
		if (now - recordedAt > SELF_WRITE_TTL_MS) {
			writes.delete(hash);
		}
	}

	const hash = createHash("sha256").update(content).digest("hex");
	writes.delete(hash);
	writes.set(hash, now);
	while (writes.size > MAX_SELF_WRITES_PER_PATH) {
		const oldestHash = writes.keys().next().value;
		if (oldestHash === undefined) {
			break;
		}
		writes.delete(oldestHash);
	}
	selfWritesByPath.set(absPath, writes);
}

/**
 * Returns whether a settings content hash was recently written by this process.
 * A matching entry is consumed so a later identical external edit is not suppressed.
 */
export function wasSelfWrite(absPath: string, hash: string): boolean {
	const writes = selfWritesByPath.get(absPath);
	if (!writes) {
		return false;
	}

	const now = selfWriteClock();
	for (const [trackedHash, recordedAt] of writes) {
		if (now - recordedAt > SELF_WRITE_TTL_MS) {
			writes.delete(trackedHash);
		}
	}

	if (!writes.delete(hash)) {
		if (writes.size === 0) {
			selfWritesByPath.delete(absPath);
		}
		return false;
	}
	if (writes.size === 0) {
		selfWritesByPath.delete(absPath);
	}
	return true;
}

/** Test-only hook for isolating process-wide self-write tracker state. */
export function __resetSelfWriteTrackerForTests(): void {
	selfWritesByPath.clear();
}

/** Test-only hook for deterministically advancing the self-write tracker clock. */
export function __setSelfWriteTrackerClockForTests(clock: (() => number) | undefined = undefined): void {
	selfWriteClock = clock ?? Date.now;
}

/**
 * omo#15455: `contextFiles.stopAt` bounds the project-settings walk like every other upward walk. A caller without
 * loaded settings gets the environment's boundary; the settings manager passes the one its global settings name.
 */
function environmentStopAt(agentDir: string, homeDir: string): string | undefined {
	return resolveInstructionScope({ agentDir, env: process.env, homeDir }).stopAt;
}

function getSettingsDirectory(
	cwd: string,
	agentDir: string,
	scope: SettingsScope,
	homeDir: string,
	stopAt: string | undefined = environmentStopAt(agentDir, homeDir),
): string {
	if (scope === "global") return resolvePath(agentDir);
	return resolveProjectSettingsDirectory(cwd, homeDir, stopAt);
}

/** Resolve the existing settings source, preferring JSONC when both formats exist. */
export function resolveSettingsSource(
	cwd: string,
	agentDir: string,
	scope: SettingsScope,
	homeDir: string = homedir(),
	stopAt?: string,
): SettingsSourceSelection | undefined {
	if (scope === "project") {
		return resolveProjectSettingsSource(cwd, homeDir, stopAt ?? environmentStopAt(agentDir, homeDir));
	}
	return runSync(settingsSourceIn(getSettingsDirectory(cwd, agentDir, scope, homeDir), scope));
}

/** The settings file one folder selects: `settings.jsonc` wins over `settings.json`. */
function* settingsSourceIn(
	directory: string,
	scope: SettingsScope,
): Walk<SettingsSourceSelection | undefined, FolderProbe> {
	const jsoncPath = join(directory, "settings.jsonc");
	if (yield* exists(jsoncPath)) return { path: jsoncPath, format: "jsonc", reason: "explicit-jsonc", scope };
	const jsonPath = join(directory, "settings.json");
	if (yield* exists(jsonPath)) return { path: jsonPath, format: "json", reason: "json-only", scope };
	return undefined;
}

/** Returns the selected settings path, or the legacy JSON write target when no source exists. */
export function getSettingsPath(
	cwd: string,
	agentDir: string,
	scope: SettingsScope,
	homeDir: string = homedir(),
): string {
	return (
		resolveSettingsSource(cwd, agentDir, scope, homeDir)?.path ??
		join(getSettingsDirectory(cwd, agentDir, scope, homeDir), "settings.json")
	);
}

/** Returns the stable virtual path used to identify in-memory settings storage writes. */
export function getInMemorySettingsPath(scope: SettingsScope): string {
	return scope === "global" ? "/__senpi_in_memory__/settings.json" : "/__senpi_in_memory__/.senpi/settings.json";
}

/**
 * Why project content may or may not be read: "decided" (a saved yes, `--approve`, Full access, an extension or an
 * RPC decision), "vacuous" (nothing gated was found, so nothing was asked and nothing project-scoped is read), or
 * "untrusted". Only "decided" reads project content.
 */
export type ProjectTrustBasis = "decided" | "vacuous" | "untrusted";

export interface SettingsManagerCreateOptions {
	/**
	 * The person's trust decision for the project: `true` or `false` only from a real decision (the trust prompt, a saved
	 * folder decision, `--approve`/`--no-approve`, `defaultProjectTrust`, a Full access session). Absent means no decision:
	 * the project file is still read, but the project is untrusted unless `create()` finds a decision saved for the folder
	 * (senpi#8324).
	 */
	projectTrusted?: boolean;
	/** The project trust exists only because the session runs Full access (senpi#3414): leaving it withdraws the trust. */
	trustFromFullAccess?: boolean;
	/** The launch named the project trust explicitly (`--approve`/`--no-approve`): nothing in the session may change it. */
	projectTrustLocked?: boolean;
	/**
	 * The folder held nothing gated when the session opened, so nothing was asked and nobody decided: the trust is "vacuous".
	 * Overrides `projectTrusted` with `false` (nothing project-scoped is read); gated content that appears later needs a
	 * decision (`needsProjectTrustDecision`).
	 */
	projectTrustVacuous?: boolean;
	/**
	 * What the trust store held for the folder when `projectTrusted` was decided (`null`: nothing saved). A "Do not trust"
	 * saved after that withdraws the trust at the next gated action; one already saved then does not. A manager given no
	 * `projectTrusted` takes the read that decides its saved trust as the basis. One given a decision without a basis
	 * reads nothing at creation (a throwaway reader, not a session's gate): its first look at the store is the basis.
	 */
	projectTrustBasis?: ProjectTrustDecision;
}

/** The decision a create option set names: a vacuous trust is `false`, whatever `projectTrusted` says. */
function projectTrustedOf(options: SettingsManagerCreateOptions): boolean | undefined {
	return options.projectTrustVacuous === true ? false : options.projectTrusted;
}

/** The project settings file as stored, read whether or not the project is trusted (reading runs nothing). */
export interface ProjectSettingsFile {
	path: string;
	exists: boolean;
	settings: Settings | null;
	error: string | null;
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
	/** Optional separate bookkeeping store. Backends without it retain legacy global persistence. */
	withStateLock?(fn: (current: string | undefined) => string | undefined): void;
	withStateLockAsync?(fn: (current: string | undefined) => string | undefined): Promise<void>;
	tryWithStateLock?(fn: (current: string | undefined) => string | undefined): boolean;
	/** omo#15455: the global settings' `contextFiles`, read before the project source is chosen. */
	useInstructionSettings?(settings: InstructionScopeSettings | undefined): void;
	/**
	 * The same locked read-modify-write without blocking the caller's thread while another writer
	 * holds the lock. Queued saves use it when present; `withLock` stays for synchronous callers.
	 */
	withLockAsync?(
		scope: SettingsScope,
		fn: (current: string | undefined) => string | undefined,
		underLock?: () => void,
	): Promise<void>;
	/** `withLock` when the lock is free right now; false (and nothing written) when it is held. */
	tryWithLock?(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): boolean;
	selectSource?(scope: SettingsScope): SettingsSourceSelection | undefined;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

type SettingsPaths = Partial<Record<SettingsScope, string>>;

function toSettingsError(scope: SettingsScope, error: unknown, path?: string): SettingsError {
	return {
		scope,
		...(path ? { path } : {}),
		error: error instanceof Error ? error : new Error(String(error)),
	};
}

class SettingsLockBusy extends Error {}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;
	private readonly cwd: string;
	private readonly agentDir: string;
	private readonly homeDir: string;
	private projectStopAt: string | undefined;

	constructor(cwd: string, agentDir: string, homeDir: string = homedir()) {
		this.cwd = cwd;
		this.agentDir = agentDir;
		this.homeDir = homeDir;
		this.globalSettingsPath = getSettingsPath(cwd, agentDir, "global", homeDir);
		this.projectSettingsPath = getSettingsPath(cwd, agentDir, "project", homeDir);
		this.projectStopAt = environmentStopAt(agentDir, homeDir);
	}

	useInstructionSettings(settings: InstructionScopeSettings | undefined): void {
		this.projectStopAt = resolveInstructionScope({
			...(settings === undefined ? {} : { settings }),
			agentDir: this.agentDir,
			env: process.env,
			homeDir: this.homeDir,
		}).stopAt;
	}

	selectSource(scope: SettingsScope): SettingsSourceSelection | undefined {
		const stopAt = scope === "project" ? this.projectStopAt : undefined;
		const source = resolveSettingsSource(this.cwd, this.agentDir, scope, this.homeDir, stopAt);
		const path =
			source?.path ??
			join(getSettingsDirectory(this.cwd, this.agentDir, scope, this.homeDir, stopAt), "settings.json");
		if (scope === "global") this.globalSettingsPath = path;
		else this.projectSettingsPath = path;
		return source;
	}

	private tryAcquireLockSync(path: string): () => void {
		try {
			return lockfile.lockSync(path, { ...FILE_STORAGE_LOCK_OPTIONS, retries: 0 });
		} catch (error) {
			if (isLockError(error)) throw new SettingsLockBusy();
			throw error;
		}
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const startedAt = Date.now();
		let attempt = 0;
		while (true) {
			try {
				return lockfile.lockSync(path, { ...FILE_STORAGE_LOCK_OPTIONS, retries: 0 });
			} catch (error) {
				if (!isLockError(error)) throw error;
				const waitedMs = Date.now() - startedAt;
				if (waitedMs >= FILE_STORAGE_SYNC_LOCK_BUDGET_MS) {
					throw new CredentialStoreBusyError(path, waitedMs, error);
				}
				const delayMs = Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					FILE_STORAGE_SYNC_LOCK_BUDGET_MS - waitedMs,
				);
				attempt++;
				const sleeper = new Int32Array(new SharedArrayBuffer(4));
				Atomics.wait(sleeper, 0, 0, delayMs);
			}
		}
	}

	private async acquireLockWithRetry(path: string): Promise<HeldFileLock> {
		const startedAt = Date.now();
		let attempt = 0;
		while (true) {
			try {
				return await lockWithLossHandling(path, { ...FILE_STORAGE_LOCK_OPTIONS, retries: 0 });
			} catch (error) {
				if (!isLockError(error)) throw error;
				const waitedMs = Date.now() - startedAt;
				if (waitedMs >= FILE_STORAGE_LOCK_RETRY_BUDGET_MS) {
					throw new CredentialStoreBusyError(path, waitedMs, error);
				}
				const delayMs = Math.min(
					FILE_STORAGE_LOCK_RETRY_MIN_DELAY_MS * 2 ** attempt,
					FILE_STORAGE_LOCK_RETRY_MAX_DELAY_MS,
					FILE_STORAGE_LOCK_RETRY_BUDGET_MS - waitedMs,
				);
				attempt++;
				await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
			}
		}
	}

	/**
	 * `withLock` for queued saves. Waiting on a busy lock used `Atomics.wait` on the UI thread: a
	 * settings write per turn (tip history) froze typing for up to a second whenever the lock was
	 * held elsewhere. The protocol is unchanged: lock-free read, merge, re-merge under the lock if
	 * another writer won, then publish through a same-directory temp file and rename.
	 */
	async withLockAsync(
		scope: SettingsScope,
		fn: (current: string | undefined) => string | undefined,
		underLock?: () => void,
	): Promise<void> {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		return this.withPathLockAsync(path, fn, underLock);
	}

	withStateLockAsync(fn: (current: string | undefined) => string | undefined): Promise<void> {
		return this.withPathLockAsync(join(resolvePath(this.agentDir), "state.json"), fn);
	}

	private async withPathLockAsync(
		path: string,
		fn: (current: string | undefined) => string | undefined,
		underLock?: () => void,
	): Promise<void> {
		const readCurrent = async (): Promise<string | undefined> => {
			try {
				return await readFile(path, "utf-8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
		};
		const current = await readCurrent();
		let next = fn(current);
		if (next === undefined) return;
		assertSettingsWriteAllowedInTests(path);
		await mkdir(dirname(path), { recursive: true });
		const lock = await this.acquireLockWithRetry(path);
		try {
			// The wait may have outlived the caller's permission to write (e.g. project trust revoked).
			underLock?.();
			const lockedContent = await readCurrent();
			if (lockedContent !== current) next = fn(lockedContent);
			if (next !== undefined) {
				const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
				try {
					await writeFile(tempPath, next, "utf-8");
					lock.assertHeld();
					await rename(tempPath, path);
					// After the rename: a failed publish must not mark identical content as our own write.
					recordSelfWrite(path, next);
				} catch (error) {
					await rm(tempPath, { force: true });
					throw error;
				}
			}
		} finally {
			await lock.release();
		}
	}

	tryWithLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): boolean {
		try {
			this.withLock(scope, fn, false);
			return true;
		} catch (error) {
			if (error instanceof SettingsLockBusy) return false;
			throw error;
		}
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined, waitForLock = true): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		this.withPathLock(path, fn, waitForLock);
	}

	withStateLock(fn: (current: string | undefined) => string | undefined): void {
		this.withPathLock(join(resolvePath(this.agentDir), "state.json"), fn);
	}

	tryWithStateLock(fn: (current: string | undefined) => string | undefined): boolean {
		try {
			this.withPathLock(join(resolvePath(this.agentDir), "state.json"), fn, false);
			return true;
		} catch (error) {
			if (error instanceof SettingsLockBusy) return false;
			throw error;
		}
	}

	private withPathLock(
		path: string,
		fn: (current: string | undefined) => string | undefined,
		waitForLock = true,
	): void {
		const dir = dirname(path);

		// Read without the lock: writers publish atomically via temp+rename below, so
		// a reader can never observe partial content. Read-only callers therefore skip
		// lock acquisition entirely (no lock churn, no lock-dir filesystem events).
		const current = existsSync(path) ? readFileSync(path, "utf-8") : undefined;
		let next = fn(current);
		if (next === undefined) {
			return;
		}
		assertSettingsWriteAllowedInTests(path);
		// Only create directory when we actually need to write
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const release = waitForLock ? this.acquireLockSyncWithRetry(path) : this.tryAcquireLockSync(path);
		try {
			const underLock = existsSync(path) ? readFileSync(path, "utf-8") : undefined;
			if (underLock !== current) {
				// Lost a write race: re-merge against the winner's content under the lock.
				next = fn(underLock);
			}
			if (next !== undefined) {
				// Publish atomically: write a same-directory temp file, then rename over
				// the settings path so lock-free readers never see a torn write.
				const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
				try {
					writeFileSync(tempPath, next, "utf-8");
					recordSelfWrite(path, next);
					renameSync(tempPath, path);
				} catch (error) {
					rmSync(tempPath, { force: true });
					throw error;
				}
			}
		} finally {
			release();
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;
	private state: string | undefined;

	withStateLock(fn: (current: string | undefined) => string | undefined): void {
		const next = fn(this.state);
		if (next !== undefined) this.state = next;
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
			recordSelfWrite(getInMemorySettingsPath(scope), next);
		}
	}
}

export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private settings: Settings;
	/** The decision the manager was given; `undefined` is no decision, which is untrusted (senpi#8324). */
	private projectTrusted: boolean | undefined;
	/**
	 * Set by `create()` without a trust decision: the project keys that name an executable follow the decision saved for
	 * this folder on every read of the project file, not only the first (senpi#6362, #7635).
	 */
	private savedTrustFolder: { readonly cwd: string; readonly agentDir: string } | undefined;
	/** The decision saved for `savedTrustFolder`, read with the project file; only meaningful without a decision. */
	private savedTrust = false;
	/** Set by `create()`: the folder this manager decides trust for, with the cached facts that withdraw that trust. */
	private trustFolder: ProjectTrustFolder | undefined;
	/** CLI/SDK overrides (`applyOverrides`): never persisted, re-applied on every recompute. */
	private runtimeOverrides: Settings = {};
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private settingsPaths: SettingsPaths;
	private selectedSources = new Map<SettingsScope, SettingsSourceSelection>();
	private sourceListeners: SettingsSourceListener[] = [];
	private providerSettingsListeners = new Set<() => void>();

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[],
		projectTrusted: boolean | undefined,
		initialSources: readonly SettingsSourceSelection[] = [],
		settingsPaths: SettingsPaths = {},
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settingsPaths = settingsPaths;
		for (const source of initialSources) this.selectedSources.set(source.scope, source);
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		// senpi#6362: settings that name an executable or a command line are honoured only from global settings or a
		// trusted project. A reader that passes no trust decision gets the one the person saved for this folder, each
		// time the project file is read (senpi#7635).
		// One synchronous read at most: a reader without a decision reads the saved one, and that read is also the basis a
		// later "Do not trust" is compared with. A given decision reads nothing here: per-turn readers create one.
		const savedTrustFolder = projectTrustedOf(options) === undefined ? { cwd, agentDir } : undefined;
		const saved = savedTrustFolder === undefined ? undefined : readSavedProjectTrust(cwd, agentDir);
		const manager = SettingsManager.build(
			new FileSettingsStorage(cwd, agentDir),
			options,
			savedTrustFolder,
			saved === true,
		);
		const readBasis = savedTrustFolder === undefined ? undefined : (saved ?? "unreadable");
		manager.trustFolder = new ProjectTrustFolder(
			cwd,
			agentDir,
			options.projectTrustVacuous === true,
			options.projectTrustBasis === undefined ? readBasis : options.projectTrustBasis,
		);
		return manager;
	}

	/** Create a SettingsManager from an arbitrary storage backend; no `projectTrusted` means an untrusted project. */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return SettingsManager.build(storage, options, undefined);
	}

	private static build(
		storage: SettingsStorage,
		options: SettingsManagerCreateOptions,
		savedTrustFolder: SettingsManager["savedTrustFolder"],
		saved?: boolean,
	): SettingsManager {
		const projectTrusted = projectTrustedOf(options);
		const initialSources: SettingsSourceSelection[] = [];
		const settingsPaths: SettingsPaths = {};
		const globalSource = storage.selectSource?.("global");
		if (globalSource) {
			initialSources.push(globalSource);
			settingsPaths.global = globalSource.path;
		}
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global", settingsPaths.global);
		storage.useInstructionSettings?.(globalLoad.settings.contextFiles);
		const projectSource = projectTrusted !== false ? storage.selectSource?.("project") : undefined;
		if (projectSource) {
			initialSources.push(projectSource);
			settingsPaths.project = projectSource.path;
		}
		const projectLoad = SettingsManager.tryLoadProject(storage, projectTrusted, settingsPaths.project);
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push(toSettingsError("global", globalLoad.error, settingsPaths.global));
		}
		if (projectLoad.error) {
			initialErrors.push(toSettingsError("project", projectLoad.error, settingsPaths.project));
		}
		for (const warning of globalLoad.warnings)
			initialErrors.push(toSettingsError("global", warning, settingsPaths.global));
		for (const warning of projectLoad.warnings)
			initialErrors.push(toSettingsError("project", warning, settingsPaths.project));

		const manager = new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			initialSources,
			settingsPaths,
		);
		manager.trustFromFullAccess = options.trustFromFullAccess === true;
		manager.projectTrustLocked = options.projectTrustLocked === true;
		manager.savedTrustFolder = savedTrustFolder;
		if (manager.dropUntrustedProjectKeys(saved))
			manager.settings = deepMergeSettings(manager.globalSettings, manager.projectSettings);
		return manager;
	}

	/** The project file as loaded for a decision: nothing when the project was declined, read otherwise. */
	private static tryLoadProject(
		storage: SettingsStorage,
		projectTrusted: boolean | undefined,
		path: string | undefined,
	): { settings: Settings; error: Error | null; warnings: Error[] } {
		return projectTrusted === false
			? { settings: {}, error: null, warnings: [] }
			: SettingsManager.tryLoadFromStorage(storage, "project", path);
	}

	/**
	 * Drops the project keys an untrusted project may not set and reports each as ignored (senpi#6362). Runs after every
	 * read of the project file by a manager given no trust decision (senpi#7635, #8324); true when it dropped any.
	 */
	private dropUntrustedProjectKeys(saved?: boolean): boolean {
		const folder = this.savedTrustFolder;
		// A folder reader keeps following the saved decision for these keys even after `setProjectTrusted` (senpi#7635).
		if (folder === undefined && this.projectTrusted !== undefined) return false;
		this.savedTrust = folder !== undefined && (saved ?? savedProjectTrusted(folder.cwd, folder.agentDir));
		const keys = executableSettingPathsIn(this.projectSettings);
		if (keys.length === 0 || this.savedTrust) return false;
		this.projectSettings = withoutSettingPaths(this.projectSettings, keys);
		// Named as the project knows it: the notice reaches every surface that shows settings errors (senpi#7633).
		const file = folder
			? relative(folder.cwd, getSettingsPath(folder.cwd, folder.agentDir, "project"))
			: (this.settingsPaths.project ?? "project settings");
		for (const key of keys)
			this.errors.push(
				toSettingsError(
					"project",
					new Error(`project setting ${key} in ${file} ignored: the project is not trusted`),
				),
			);
		return true;
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		// The caller's to trust: without `projectTrusted` the project scope is untrusted, like any manager given no decision.
		return SettingsManager.fromStorage(storage, options);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope): Settings {
		let content: string | undefined;
		storage.withLock(scope, (current) => {
			content = current;
			return undefined;
		});

		const raw = content ? parseSettingsJson(content) : {};
		// A project file belongs to the user's repository: its retired keys are ignored, never rewritten.
		if (removeRetiredSettingsKeys(raw) && scope === "global") writeRawScopedSettings(storage, scope);
		if (scope === "global" && storage.withStateLock) {
			// TODO(PR #3213 follow-up: state-fallback-removal): remove config fallback after the first migration release.
			if ([...STATE_KEYS].some((key) => Object.hasOwn(raw, key))) migrateSettingsState(storage);
			Object.assign(raw, readSettingsState(storage));
		}
		return SettingsManager.migrateSettings(raw);
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		path: string | undefined,
	): { settings: Settings; error: Error | null; warnings: Error[] } {
		try {
			const settings = SettingsManager.loadFromStorage(storage, scope);
			const warnings = [
				...dropInvalidResourceLists(settings, path ?? `${scope} settings`),
				...misplacedSettingsKeyWarnings(settings),
			];
			return { settings, error: null, warnings };
		} catch (error) {
			return { settings: {}, error: error as Error, warnings: [] };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		// Migrate renamed subscription provider ids (senpi#1989) in place, on first
		// parse: the settings block key, defaultProvider, the provider prefix of
		// defaultModel, favoriteModels, the `${provider}/${id}` keys of the model
		// maps, and retry.fallbackChains keys + the providers named inside rungs.
		// Idempotent (normalize is a no-op on canonical ids) and never hard-errors:
		// an unrecognised shape is left untouched.
		SettingsManager.migrateRenamedProviderIds(settings);

		return settings as Settings;
	}

	/** camelCase provider-settings block key, e.g. `claude-sdk-oauth` -> `claudeSdkOauthProvider`. */
	private static providerSettingsKey(providerId: string): string {
		const camel = providerId
			.split("-")
			.map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
			.join("");
		return `${camel}Provider`;
	}

	private static migrateRenamedProviderIds(settings: Record<string, unknown>): void {
		// settings block key: <legacyCamel>Provider -> <canonicalCamel>Provider
		for (const [legacyId, canonicalId] of Object.entries(LEGACY_PROVIDER_IDS)) {
			const legacyKey = SettingsManager.providerSettingsKey(legacyId);
			const canonicalKey = SettingsManager.providerSettingsKey(canonicalId);
			if (legacyKey in settings && !(canonicalKey in settings)) {
				settings[canonicalKey] = settings[legacyKey];
				delete settings[legacyKey];
			}
		}

		if (typeof settings.defaultProvider === "string") {
			settings.defaultProvider = normalizeProviderId(settings.defaultProvider);
		}
		if (typeof settings.defaultModel === "string") {
			settings.defaultModel = normalizeModelRef(settings.defaultModel);
		}
		if (Array.isArray(settings.favoriteModels)) {
			settings.favoriteModels = settings.favoriteModels.map((entry) =>
				typeof entry === "string" ? normalizeModelRef(entry) : entry,
			);
		}

		for (const field of ["modelThinkingLevels", "modelServiceTiers", "modelLastOnThinkingLevels"]) {
			const map = settings[field];
			if (typeof map === "object" && map !== null && !Array.isArray(map)) {
				settings[field] = SettingsManager.rekeyByModelRef(map as Record<string, unknown>);
			}
		}

		if (typeof settings.retry === "object" && settings.retry !== null && !Array.isArray(settings.retry)) {
			const retry = settings.retry as Record<string, unknown>;
			const chains = retry.fallbackChains;
			if (typeof chains === "object" && chains !== null && !Array.isArray(chains)) {
				const rekeyed: Record<string, unknown> = {};
				for (const [key, rungs] of Object.entries(chains as Record<string, unknown>)) {
					const nextRungs = Array.isArray(rungs)
						? rungs.map((rung) => (typeof rung === "string" ? normalizeModelRef(rung) : rung))
						: rungs;
					rekeyed[normalizeModelRef(key)] = nextRungs;
				}
				retry.fallbackChains = rekeyed;
			}
		}
	}

	/** Rewrite every `${provider}/${id}` key of a model map through normalizeModelRef. */
	private static rekeyByModelRef(map: Record<string, unknown>): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(map)) out[normalizeModelRef(key)] = value;
		return out;
	}

	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings {
		return structuredClone(this.settings);
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	/**
	 * `contextFiles.globalPath` from the user's own layers only: session overrides, then global
	 * settings. A project's `.senpi/settings.json` never redirects the user's global context file
	 * (senpi#5567), so the project layer is deliberately skipped.
	 */
	getGlobalContextFilePath(): string | undefined {
		return this.runtimeOverrides.contextFiles?.globalPath ?? this.globalSettings.contextFiles?.globalPath;
	}

	/**
	 * Where instruction files may come from (omo#15455): the environment first, then
	 * `contextFiles.agentDirOnly` / `contextFiles.stopAt` from session overrides and global settings. A
	 * project's settings are skipped, like `globalPath`: a project never decides where the user's own
	 * instructions come from.
	 */
	getInstructionScope(agentDir: string, env: NodeJS.ProcessEnv = process.env): InstructionScope {
		const overrides = this.runtimeOverrides.contextFiles;
		const global = this.globalSettings.contextFiles;
		const agentDirOnly = overrides?.agentDirOnly ?? global?.agentDirOnly;
		const stopAt = overrides?.stopAt ?? global?.stopAt;
		return resolveInstructionScope({
			settings: {
				...(agentDirOnly === undefined ? {} : { agentDirOnly }),
				...(stopAt === undefined ? {} : { stopAt }),
			},
			agentDir,
			env,
		});
	}

	/** The project settings file at `path` as stored: parsed and migrated like a load, but never gated by trust. */
	readProjectSettingsFile(path: string): ProjectSettingsFile {
		let content: string | undefined;
		try {
			this.storage.withLock("project", (current) => {
				content = current;
				return undefined;
			});
			if (content === undefined) return { path, exists: false, settings: null, error: null };
			return {
				path,
				exists: true,
				settings: SettingsManager.migrateSettings(parseSettingsJson(content)),
				error: null,
			};
		} catch (error) {
			return { path, exists: content !== undefined, settings: null, error: String(error) };
		}
	}

	/**
	 * Writes one top-level key of the project settings file (`null` removes it) through the same trusted-only,
	 * locked, merge-on-write path every project setter uses. Refuses a file that failed to load: that path skips
	 * the write silently, which an explicit caller must not mistake for success.
	 */
	async setProjectSetting(key: string, value: unknown): Promise<void> {
		this.assertProjectTrustedForWrite();
		if (this.projectSettingsLoadError) {
			throw new Error(
				`Project settings file could not be read; refusing to write: ${this.projectSettingsLoadError.message}`,
			);
		}
		const field = key as keyof Settings;
		const recordedBefore = new Set(this.errors);
		this.updateProjectSettings(field, (settings) => {
			if (value === null) delete settings[field];
			else (settings as Record<string, unknown>)[key] = value;
		});
		await this.flush();
		// The queued write records its failure instead of throwing; an explicit caller is told.
		const failure = this.errors.find((entry) => entry.scope === "project" && !recordedBefore.has(entry));
		if (failure) throw failure.error;
	}

	getProviderSettings(): Record<string, ProviderConcurrencySettings> {
		return structuredClone(this.settings.providers ?? {});
	}

	getProviderConcurrencyLimit(providerId: string): number {
		// Read boundary (senpi#1989): a `providers` block written by an earlier
		// version is keyed by the legacy provider id, so try the canonical key
		// first and then the legacy spelling instead of silently detaching the
		// user's configured limit.
		const value = readByProviderId(this.settings.providers, providerId)?.maxConcurrency;
		return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : Infinity;
	}

	subscribeToProviderSettings(listener: () => void): () => void {
		this.providerSettingsListeners.add(listener);
		return () => this.providerSettingsListeners.delete(listener);
	}

	private updateSettings(settings: Settings): void {
		this.settings = settings;
		for (const listener of this.providerSettingsListeners) listener();
	}

	getPromptCacheGoalBackstopMaxSeconds(): number {
		return (
			this.projectSettings.promptCache?.goalBackstopMaxSeconds ??
			this.globalSettings.promptCache?.goalBackstopMaxSeconds ??
			270
		);
	}

	getPromptCacheSessionAffinity(): boolean {
		return this.settings.promptCache?.sessionAffinity ?? true;
	}

	getPromptCacheKeepAliveSettings(): Required<PromptCacheKeepAliveSettings> {
		const configured = this.settings.promptCache?.keepAlive;
		return {
			enabled: configured?.enabled ?? false,
			maxRequestsPerSession: configured?.maxRequestsPerSession ?? 3,
			maxCostUsdPerSession: configured?.maxCostUsdPerSession ?? 0.05,
			marginSeconds: configured?.marginSeconds ?? 60,
		};
	}

	getAskUserSettings(): { enabled: boolean; timeoutMinutes: number; bell: boolean } {
		const configured = this.settings.askUser;
		return {
			enabled: typeof configured?.enabled === "boolean" ? configured.enabled : true,
			timeoutMinutes: resolveAskUserTimeoutMinutes(configured?.timeoutMinutes),
			bell: typeof configured?.bell === "boolean" ? configured.bell : true,
		};
	}

	getJobWidgetsSettings(): { enabled: boolean; model: string | undefined; authorAfterMs: number } {
		const configured = this.settings.jobWidgets;
		const model = typeof configured?.model === "string" ? configured.model.trim() : "";
		const after = configured?.authorAfterMs;
		return {
			enabled: typeof configured?.enabled === "boolean" ? configured.enabled : true,
			model: model.length > 0 ? model : undefined,
			authorAfterMs:
				typeof after === "number" && Number.isFinite(after) && after >= 0
					? Math.trunc(after)
					: JOB_WIDGETS_DEFAULT_AUTHOR_AFTER_MS,
		};
	}

	getEngineTurnSettings(): { maxPerUserInput: number; maxToolFreePerMinute: number; maxPerResumeWindow: number } {
		const configured = this.settings.engineTurns;
		const limit = (value: unknown, fallback: number): number =>
			typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
		return {
			maxPerUserInput: limit(configured?.maxPerUserInput, MAX_ENGINE_TURNS_PER_USER_INPUT),
			maxPerResumeWindow: limit(configured?.maxPerResumeWindow, MAX_ENGINE_TURNS_PER_RESUME_WINDOW),
			maxToolFreePerMinute: limit(configured?.maxToolFreePerMinute, MAX_TOOL_FREE_ENGINE_TURNS_PER_WINDOW),
		};
	}

	getTurnInactivityMs(): number | undefined {
		return this.settings.turn_inactivity_ms;
	}

	getTurnMaxRuntimeMs(): number | undefined {
		return this.settings.turn_max_runtime_ms;
	}

	/** The user's thread chain count limit (`threads.chainCountLimit`, K8): a non-negative integer, else unlimited. */
	getThreadChainCountLimit(): number | undefined {
		const configured = this.settings.threads?.chainCountLimit;
		return typeof configured === "number" && Number.isSafeInteger(configured) && configured >= 0
			? configured
			: undefined;
	}

	/** The user's `todo.firstTurnPlan`, else `fallback`: the default the active prompt preset declares. */
	getTodoFirstTurnPlan(fallback: TodoFirstTurnPlan = "force"): TodoFirstTurnPlan {
		const configured = this.settings.todo?.firstTurnPlan;
		return configured === "force" || configured === "remind" || configured === "off" ? configured : fallback;
	}

	getTodoTurnEndBackstop(): boolean {
		const configured = this.settings.todo?.turnEndBackstop;
		return typeof configured === "boolean" ? configured : true;
	}

	/**
	 * True only when project trust is DECIDED: the one given, else the one saved for the folder (`create()`); never a
	 * default, and never a vacuous trust. The one answer every reader of project content consults. Answers from the cache
	 * without touching the disk; a gated action awaits `refreshProjectTrust()` instead. While the last look at the trust
	 * store failed, only a trust the launch named holds.
	 */
	isProjectTrusted(): boolean {
		this.withdrawStaleTrust();
		if (this.trustFolder?.unreadable === true && !this.projectTrustLocked) return false;
		return this.projectTrusted ?? this.savedTrust;
	}

	/**
	 * The trust decision read fresh, asynchronously: the trust store is read again when any process wrote it since the
	 * last look. Run at reload and at every turn start, and awaited by every action project trust gates.
	 */
	async refreshProjectTrust(): Promise<boolean> {
		await this.trustFolder?.refreshStore();
		return this.isProjectTrusted();
	}

	/**
	 * Withdraws, from the cache alone, a trust a "Do not trust" covers (saved in this process, or found saved by another one
	 * at the last `refreshProjectTrust()`). A launch flag's trust is never withdrawn. That "Do not trust" is also the
	 * decision a vacuous trust waited for: the folder is untrusted from then on, and nothing more is written into it.
	 */
	private withdrawStaleTrust(): void {
		const folder = this.trustFolder;
		if (folder === undefined) return;
		const withdrawn = folder.takeStoreWithdrawal();
		if (withdrawn) folder.decided();
		if (withdrawn && this.savedTrust && this.dropUntrustedProjectKeys(false))
			this.updateSettings(this.mergedSettings());
		if (this.projectTrusted !== true || this.projectTrustLocked) return;
		if (withdrawn) this.applyProjectTrusted(false);
	}

	/** Why project content is or is not read: "vacuous" until a decision, else from `isProjectTrusted()`. */
	getProjectTrustBasis(): ProjectTrustBasis {
		// Read first: a withdrawal it takes ends a vacuous trust.
		const trusted = this.isProjectTrusted();
		if (this.trustFolder?.vacuous === true) return "vacuous";
		return trusted ? "decided" : "untrusted";
	}

	/**
	 * True while the session's trust is "vacuous" (its folder held nothing gated at open, so nothing was asked and
	 * nothing project-scoped is read) and the folder now holds gated content: a decision is needed.
	 */
	async needsProjectTrustDecision(): Promise<boolean> {
		return (await this.trustFolder?.probe()) === true;
	}

	private projectTrustLocked = false;

	/** True when the launch named the project trust explicitly; a trust decision saved in the session cannot apply. */
	isProjectTrustLocked(): boolean {
		return this.projectTrustLocked;
	}

	/**
	 * True when this session's project trust came only from its Full access preset (never asked, never
	 * saved): leaving Full access withdraws it, and going back restores it (senpi#3414, #3420).
	 */
	private trustFromFullAccess = false;

	isTrustFromFullAccess(): boolean {
		return this.trustFromFullAccess && this.projectTrusted === true;
	}

	/** True when a Full-access-only trust was withdrawn in this session and Full access may restore it. */
	canRestoreFullAccessTrust(): boolean {
		return this.trustFromFullAccess && this.projectTrusted === false;
	}

	/** Counts project-trust changes; a reload compares it before installing what it loaded (#3420). */
	private trustEpoch = 0;

	getTrustEpoch(): number {
		return this.trustEpoch;
	}

	/** A trust decision: the session's trust is no longer vacuous. */
	setProjectTrusted(trusted: boolean): void {
		this.trustFolder?.decided();
		this.applyProjectTrusted(trusted);
	}

	private applyProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.trustEpoch += 1;
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		if (!trusted) {
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.updateSettings(this.mergedSettings());
			return;
		}

		this.selectAndPublishSource("project");
		const projectLoad = SettingsManager.tryLoadProject(this.storage, trusted, this.selectedPath("project"));
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) {
			this.recordError("project", projectLoad.error);
		}
		for (const warning of projectLoad.warnings) this.recordError("project", warning);
		this.dropUntrustedProjectKeys();
		this.updateSettings(this.mergedSettings());
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		await this.refreshProjectTrust();
		this.selectAndPublishSource("global");
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global", this.selectedPath("global"));
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
			for (const warning of globalLoad.warnings) this.recordError("global", warning);
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		if (this.projectTrusted !== false) this.selectAndPublishSource("project");
		const projectLoad = SettingsManager.tryLoadProject(
			this.storage,
			this.projectTrusted,
			this.selectedPath("project"),
		);
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
			for (const warning of projectLoad.warnings) this.recordError("project", warning);
			this.dropUntrustedProjectKeys();
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}

		this.updateSettings(this.mergedSettings());
	}

	getSelectedSettingsSources(): SettingsSourceSelection[] {
		return [...this.selectedSources.values()].map((source) => ({ ...source }));
	}

	subscribeToSourceSelection(listener: SettingsSourceListener): () => void {
		this.sourceListeners.push(listener);
		return () => {
			const index = this.sourceListeners.indexOf(listener);
			if (index !== -1) this.sourceListeners.splice(index, 1);
		};
	}

	private selectedPath(scope: SettingsScope): string | undefined {
		return this.selectedSources.get(scope)?.path ?? this.settingsPaths[scope];
	}

	private selectAndPublishSource(scope: SettingsScope): void {
		const source = this.storage.selectSource?.(scope);
		if (!source) {
			this.selectedSources.delete(scope);
			return;
		}
		this.selectedSources.set(scope, source);
		for (const listener of this.sourceListeners) listener({ ...source });
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.runtimeOverrides = deepMergeSettings(this.runtimeOverrides, overrides);
		this.updateSettings(this.mergedSettings());
	}

	/** Persisted global+project settings with the session-only override layer on top. */
	private mergedSettings(): Settings {
		return deepMergeSettings(deepMergeSettings(this.globalSettings, this.projectSettings), this.runtimeOverrides);
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.runtimeOverrides = withoutOverride(this.runtimeOverrides, field, nestedKey);
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.runtimeOverrides = withoutOverride(this.runtimeOverrides, field, nestedKey);
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	// Writing is the person's own action in the session, not trust in the file's contents: only a declined project refuses
	// it, as before (senpi#7635).
	private assertProjectTrustedForWrite(): void {
		if (this.projectTrusted === false) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		const normalizedError = error instanceof Error ? error : new Error(String(error));
		this.errors.push(toSettingsError(scope, normalizedError, this.settingsPaths[scope]));
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => void | Promise<void>): void {
		this.writeQueue = this.writeQueue
			.then(async () => {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				await task();
				this.clearModifiedScope(scope);
			})
			.catch((error) => {
				this.recordError(scope, error);
			});
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
		state = false,
	): void | Promise<void> {
		const merge = (current: string | undefined): string | undefined => {
			const raw = state ? parseStateSettings(this.storage, current) : current ? parseSettingsJson(current) : {};
			const currentFileSettings = SettingsManager.migrateSettings(structuredClone(raw));
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				if (modifiedNestedFields.has(field) && typeof value === "object" && value !== null) {
					const nestedModified = modifiedNestedFields.get(field)!;
					const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
					const inMemoryNested = value as Record<string, unknown>;
					const mergedNested = { ...baseNested };
					for (const nestedKey of nestedModified) {
						if (inMemoryNested[nestedKey] === undefined) delete mergedNested[nestedKey];
						else mergedNested[nestedKey] = inMemoryNested[nestedKey];
					}
					(mergedSettings as Record<string, unknown>)[field] = mergedNested;
				} else if (value === undefined) {
					delete mergedSettings[field];
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}

			// Compare parsed values, not serialized formatting: no-op saves preserve JSONC and whitespace.
			return isDeepStrictEqual(currentFileSettings, mergedSettings)
				? undefined
				: JSON.stringify(mergedSettings, null, 2);
		};
		const storage = this.storage;
		if (state && storage.withStateLock) {
			if (!storage.withStateLockAsync || !storage.tryWithStateLock) {
				storage.withStateLock(merge);
				return;
			}
			if (storage.tryWithStateLock(merge)) return;
			return storage.withStateLockAsync(merge);
		}
		if (!storage.withLockAsync || !storage.tryWithLock) {
			storage.withLock(scope, merge);
			return;
		}
		// Uncontended (the normal case): written before save() returns, as callers expect. Only when
		// another writer holds the lock does the wait move off the UI thread.
		if (storage.tryWithLock(scope, merge)) return;
		return storage.withLockAsync(
			scope,
			merge,
			scope === "project" ? () => this.assertProjectTrustedForWrite() : undefined,
		);
	}

	private save(): void {
		this.updateSettings(this.mergedSettings());

		if (this.globalSettingsLoadError) {
			return;
		}

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		this.enqueueWrite("global", async () => {
			if (this.storage.withStateLock) {
				const stateFields = new Set([...modifiedFields].filter((key) => STATE_KEYS.has(key)));
				if (stateFields.size > 0) {
					try {
						await this.persistScopedSettings(
							"global",
							snapshotGlobalSettings,
							stateFields,
							modifiedNestedFields,
							true,
						);
					} catch (error) {
						logStateError(this.storage, error);
					}
				}
				for (const key of STATE_KEYS) modifiedFields.delete(key);
			}
			if (modifiedFields.size > 0) {
				await this.persistScopedSettings("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
			}
		});
	}

	private saveProjectSettings(settings: Settings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.updateSettings(this.mergedSettings());

		if (this.projectSettingsLoadError) {
			return;
		}

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		this.enqueueWrite("project", () =>
			this.persistScopedSettings("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields),
		);
	}

	private updateProjectSettings(field: keyof Settings, update: (settings: Settings) => void): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		update(projectSettings);
		this.markProjectModified(field);
		this.saveProjectSettings(projectSettings);
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getChangelogSeen(source = "engine"): string | undefined {
		return (
			this.settings.changelogSeen?.[source] ?? (source === "engine" ? this.settings.lastChangelogVersion : undefined)
		);
	}

	setChangelogSeen(source: string, version: string): void {
		if (!source || this.globalSettings.changelogSeen?.[source] === version) return;
		this.globalSettings.changelogSeen = { ...(this.globalSettings.changelogSeen ?? {}), [source]: version };
		this.markModified("changelogSeen", source);
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || "all";
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	/** Thinking level last set for this exact model, or undefined when unknown/invalid on disk. */
	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return readModelMemoryEntry(
			this.settings.modelThinkingLevels,
			modelMemoryKey(provider, modelId),
			THINKING_LEVEL_VALUES,
		) as ThinkingLevel | undefined;
	}

	/** Remember (or with `undefined`, forget) this model's effective thinking level in GLOBAL settings. */
	setModelThinkingLevel(
		provider: string,
		modelId: string,
		level: ThinkingLevel | undefined,
		options: { preserveLastOn?: boolean } = {},
	): void {
		const key = modelMemoryKey(provider, modelId);
		const existing = this.globalSettings.modelThinkingLevels;
		const map: Record<string, ThinkingLevel> =
			typeof existing === "object" && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
		if (level === undefined) {
			delete map[key];
		} else {
			map[key] = level;
		}
		this.globalSettings.modelThinkingLevels = map;
		// Nested key only: concurrent sessions writing OTHER models must survive the merge.
		this.markModified("modelThinkingLevels", key);

		// `off` is durable effective state, but it must not erase the level `/reasoning on` restores.
		if (level !== "off" && !options.preserveLastOn) {
			this.updateModelLastOnThinkingLevel(key, level);
		}
		this.save();
	}

	/** Last non-off thinking level for this exact model, or undefined when unknown/invalid on disk. */
	getModelLastOnThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		const level = readModelMemoryEntry(
			this.settings.modelLastOnThinkingLevels,
			modelMemoryKey(provider, modelId),
			THINKING_LEVEL_VALUES,
		) as ThinkingLevel | undefined;
		return level === "off" ? undefined : level;
	}

	/** Remember (or with `undefined`, forget) this model's last non-off level in GLOBAL settings. */
	setModelLastOnThinkingLevel(provider: string, modelId: string, level: ThinkingLevel | undefined): void {
		this.updateModelLastOnThinkingLevel(modelMemoryKey(provider, modelId), level === "off" ? undefined : level);
		this.save();
	}

	private updateModelLastOnThinkingLevel(key: string, level: ThinkingLevel | undefined): void {
		const existing = this.globalSettings.modelLastOnThinkingLevels;
		const map: Record<string, ThinkingLevel> =
			typeof existing === "object" && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
		if (level === undefined) {
			delete map[key];
		} else {
			map[key] = level;
		}
		this.globalSettings.modelLastOnThinkingLevels = map;
		this.markModified("modelLastOnThinkingLevels", key);
	}

	/** Service tier last set for this exact model, or undefined when unknown/invalid on disk. */
	getModelServiceTier(provider: string, modelId: string): ModelServiceTier | undefined {
		return readModelMemoryEntry(
			this.settings.modelServiceTiers,
			modelMemoryKey(provider, modelId),
			MODEL_SERVICE_TIER_VALUES,
		) as ModelServiceTier | undefined;
	}

	/** Remember (or with `undefined`, forget) this model's service tier in GLOBAL settings. */
	setModelServiceTier(provider: string, modelId: string, tier: ModelServiceTier | undefined): void {
		const key = modelMemoryKey(provider, modelId);
		const existing = this.globalSettings.modelServiceTiers;
		const map: Record<string, ModelServiceTier> =
			typeof existing === "object" && existing !== null && !Array.isArray(existing) ? { ...existing } : {};
		if (tier === undefined) {
			delete map[key];
		} else {
			map[key] = tier;
		}
		this.globalSettings.modelServiceTiers = map;
		this.markModified("modelServiceTiers", key);
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	getOpenAIServiceTier(): OpenAISettings["serviceTier"] {
		return this.settings.openai?.serviceTier;
	}

	setTransport(transport: TransportSetting): void {
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return compactionEnabled(this.settings.compaction);
	}

	setCompactionEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	/**
	 * Token budgets resolve through the per-model override table (`compaction.modelOverrides`,
	 * exact `provider/modelId` keys) before the ordinary setting and the built-in default.
	 */
	getCompactionReserveTokens(forModel?: CompactionModelSelector): number {
		return compactionReserveTokens(this.settings.compaction, forModel);
	}

	getCompactionKeepRecentTokens(forModel?: CompactionModelSelector): number {
		return compactionKeepRecentTokens(this.settings.compaction, forModel);
	}

	getCompactionSettings(forModel?: CompactionModelSelector): ResolvedCompactionSettings & { model?: string } {
		return {
			...resolveCompactionSettings(this.settings.compaction, forModel),
			// `compaction.model` is the summarization model, a different concept from the
			// session model whose per-model token budgets `forModel` resolves.
			model: this.settings.compaction?.model,
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	/** True when the user explicitly configured retry.maxAgentDelayMs in settings (not the shipped default). */
	isRetryMaxAgentDelayMsConfigured(): boolean {
		return this.settings.retry?.maxAgentDelayMs !== undefined;
	}

	getRetrySettings(): {
		enabled: boolean;
		maxRetries: number;
		baseDelayMs: number;
		maxAgentDelayMs: number;
	} {
		return {
			enabled: this.getRetryEnabled(),
			// Derived, not duplicated: the one `retry.maxRetries` key must mean the
			// same budget on every consumer, so the default tracks the shipped profile.
			maxRetries: this.settings.retry?.maxRetries ?? SENPI_DEFAULT_RETRY_PROFILE.turn.maxRetries,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 2000,
			maxAgentDelayMs: this.settings.retry?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		};
	}

	/**
	 * Abort a turn when the provider silently substitutes the requested model
	 * after a classifier decline, so model choice stays with the configured
	 * fallback chain instead of the provider. Defaults to enabled.
	 */
	getAbortServerSideFallback(): boolean {
		return resolveAbortServerSideFallback(this.settings.retry);
	}

	/** Raw retry.fallbackChains value before sanitization, for startup validation warnings. */
	getRawFallbackChains(): unknown {
		return this.settings.retry?.fallbackChains;
	}

	/**
	 * Which scope supplied `retry.fallbackChains`, so a validation warning can name
	 * the file to open. Project scope wins because it replaces the global chain map
	 * wholesale. Returns undefined when no scope configured chains and the resolved
	 * map is therefore the shipped defaults.
	 */
	getFallbackChainsScope(): SettingsScope | undefined {
		if (this.projectSettings.retry?.fallbackChains !== undefined) return "project";
		if (this.globalSettings.retry?.fallbackChains !== undefined) return "global";
		return undefined;
	}

	getRetryFallbackSettings(): ResolvedRetryFallbackSettings {
		// Chains in the session-only override layer (applyRetryFallbackProfile, or an SDK applyOverrides call) are the session's whole policy.
		return resolveRetryFallbackSettings(this.settings.retry, {
			sessionPolicy: this.runtimeOverrides.retry?.fallbackChains !== undefined,
		});
	}

	getFallbackCircuitSettings(): ResolvedFallbackCircuitSettings {
		return resolveFallbackCircuitSettings(this.settings.fallback);
	}

	getHintPolicySettings(): ResolvedHintPolicySettings {
		return resolveHintPolicySettings(this.settings.retry);
	}

	setFallbackChain(key: string, entries: string[]): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		const chains = this.getGlobalFallbackChains();
		this.globalSettings.retry.fallbackChains = {
			...chains,
			[key]: [...entries],
		};
		this.markModified("retry", "fallbackChains");
		this.save();
	}

	removeFallbackChain(key: string): void {
		const chains = this.getGlobalFallbackChains();
		if (!(key in chains)) {
			return;
		}
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		delete chains[key];
		this.globalSettings.retry.fallbackChains = chains;
		this.markModified("retry", "fallbackChains");
		this.save();
	}

	setModelFallbackEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.modelFallback = enabled;
		this.markModified("retry", "modelFallback");
		this.save();
	}

	setFallbackRevertPolicy(policy: FallbackRevertPolicy): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.fallbackRevertPolicy = policy;
		this.markModified("retry", "fallbackRevertPolicy");
		this.save();
	}

	private getGlobalFallbackChains(): Record<string, string[]> {
		const fallbackChains = this.globalSettings.retry?.fallbackChains;
		if (typeof fallbackChains !== "object" || fallbackChains === null || Array.isArray(fallbackChains)) {
			return {};
		}
		const chains: Record<string, string[]> = {};
		for (const [key, entries] of Object.entries(fallbackChains)) {
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				chains[key] = [...entries];
			}
		}
		return chains;
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		this.markModified("httpIdleTimeoutMs");
		this.save();
	}

	/**
	 * How long one extension's `session_shutdown` handler may run before the host
	 * warns about it. 0 disables the warning.
	 */
	getSessionShutdownHandlerWarnMs(): number {
		return (
			parseTimeoutSetting(this.settings.sessionShutdownHandlerWarnMs, "sessionShutdownHandlerWarnMs") ??
			DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS
		);
	}

	setSessionShutdownHandlerWarnMs(warnMs: number): void {
		if (!Number.isFinite(warnMs) || warnMs < 0) {
			throw new Error(`Invalid sessionShutdownHandlerWarnMs setting: ${String(warnMs)}`);
		}
		this.globalSettings.sessionShutdownHandlerWarnMs = Math.floor(warnMs);
		this.markModified("sessionShutdownHandlerWarnMs");
		this.save();
	}

	/**
	 * Hard cap on one extension's `session_shutdown` handler. On expiry the host
	 * aborts that handler's `event.signal`, reports an extension error and moves
	 * on to the next handler. 0 disables the cap (unbounded, pre-budget behavior).
	 */
	getSessionShutdownHandlerTimeoutMs(): number {
		return (
			parseTimeoutSetting(this.settings.sessionShutdownHandlerTimeoutMs, "sessionShutdownHandlerTimeoutMs") ??
			DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS
		);
	}

	setSessionShutdownHandlerTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid sessionShutdownHandlerTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.sessionShutdownHandlerTimeoutMs = Math.floor(timeoutMs);
		this.markModified("sessionShutdownHandlerTimeoutMs");
		this.save();
	}

	/**
	 * Total time the host waits on all `session_shutdown` handlers together when the
	 * process quits; each handler's own cap still applies inside it. 0 disables it.
	 */
	getSessionShutdownQuitBudgetMs(): number {
		return (
			parseTimeoutSetting(this.settings.sessionShutdownQuitBudgetMs, "sessionShutdownQuitBudgetMs") ??
			DEFAULT_SESSION_SHUTDOWN_QUIT_BUDGET_MS
		);
	}

	setSessionShutdownQuitBudgetMs(budgetMs: number): void {
		if (!Number.isFinite(budgetMs) || budgetMs < 0) {
			throw new Error(`Invalid sessionShutdownQuitBudgetMs setting: ${String(budgetMs)}`);
		}
		this.globalSettings.sessionShutdownQuitBudgetMs = Math.floor(budgetMs);
		this.markModified("sessionShutdownQuitBudgetMs");
		this.save();
	}

	/** How long one agent lifecycle event handler may run before the host reports it as stalled. 0 disables. */
	getExtensionEventHandlerWarnMs(): number {
		return (
			parseTimeoutSetting(this.settings.extensionEventHandlerWarnMs, "extensionEventHandlerWarnMs") ??
			DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS
		);
	}

	/** Hard cap on one agent lifecycle event handler; past it the session's event queue moves on. 0 disables. */
	getExtensionEventHandlerTimeoutMs(): number {
		return (
			parseTimeoutSetting(this.settings.extensionEventHandlerTimeoutMs, "extensionEventHandlerTimeoutMs") ??
			DEFAULT_EXTENSION_EVENT_HANDLER_TIMEOUT_MS
		);
	}

	getProviderRetrySettings(): {
		timeoutMs?: number;
		maxRetries?: number;
		maxRetryDelayMs: number;
	} {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs: this.settings.retry?.provider?.maxRetryDelayMs ?? 60000,
		};
	}

	/**
	 * Resolve the effective retry profile for a provider. Precedence:
	 * 1) SENPI_DEFAULT_RETRY_PROFILE is the base.
	 * 2) A provider-declared retryPolicy replaces the base entirely.
	 * 3) User global retry.maxRetries / retry.baseDelayMs apply ONLY when the
	 *    provider declared NO profile (they must not silently re-tune one).
	 * 4) Validated retry.providers.<id> patches scheduling knobs last.
	 * 5) retry.enabled === false is a hard gate: resolved turn.enabled is false.
	 */
	resolveRetryProfile(provider: { id: string; retryPolicy?: RetryPolicyProfile } | undefined): RetryPolicyProfile {
		const base = provider?.retryPolicy ?? SENPI_DEFAULT_RETRY_PROFILE;
		const declared = provider?.retryPolicy !== undefined;

		const turnBackoff = { ...base.turn.backoff };
		if (!declared) {
			if (this.settings.retry?.maxRetries !== undefined) {
				turnBackoff.baseDelayMs = this.settings.retry.baseDelayMs ?? turnBackoff.baseDelayMs;
			}
		}

		let turnMaxRetries = base.turn.maxRetries;
		let turnBaseDelayMs = turnBackoff.baseDelayMs;
		if (!declared) {
			if (this.settings.retry?.maxRetries !== undefined) turnMaxRetries = this.settings.retry.maxRetries;
			if (this.settings.retry?.baseDelayMs !== undefined) turnBaseDelayMs = this.settings.retry.baseDelayMs;
		}

		const providerOverride = this._resolveRetryProviderOverride(provider?.id);
		if (providerOverride?.turn?.maxRetries !== undefined) turnMaxRetries = providerOverride.turn.maxRetries;
		if (providerOverride?.turn?.baseDelayMs !== undefined) turnBaseDelayMs = providerOverride.turn.baseDelayMs;

		const turnEnabled = this.getRetryEnabled() ? (providerOverride?.turn?.enabled ?? base.turn.enabled) : false;

		const tierStrategy: RetryTieredHintStrategy =
			base.turn.serverHint.mode === "tiered"
				? base.turn.serverHint.strategy
				: () => {
						throw new Error("not tiered");
					};

		const turn: RetryStagePolicy = {
			enabled: turnEnabled,
			maxRetries: turnMaxRetries,
			backoff: { ...base.turn.backoff, baseDelayMs: turnBaseDelayMs },
			extractServerHint: base.turn.extractServerHint,
			serverHint:
				base.turn.serverHint.mode === "tiered" ? { mode: "tiered", strategy: tierStrategy } : base.turn.serverHint,
			classify: base.turn.classify,
		};

		return {
			id: base.id,
			providerRequest: base.providerRequest,
			turn,
			fallback: base.fallback,
		};
	}

	private _resolveRetryProviderOverride(providerId: string | undefined): RetryPolicyOverride | undefined {
		if (providerId === undefined) return undefined;
		const raw = this.settings.retry?.providers;
		if (raw === undefined) return undefined;
		const { overrides } = validateRetryProviderOverrides(raw, new Set([providerId]));
		return overrides[providerId];
	}

	/**
	 * First-request liveness cap for retries of known provider stream/transport
	 * timeouts. `retry.provider.streamRetryTimeoutMs` overrides the 30s default;
	 * 0 disables the cap without disabling queue deferral. The retry path clamps
	 * only already-enabled stream guards, so this setting never re-enables one.
	 */
	getProviderStreamRetryTimeoutMs(): number | undefined {
		const explicit = this.settings.retry?.provider?.streamRetryTimeoutMs;
		if (explicit !== undefined) {
			return explicit > 0 ? explicit : undefined;
		}
		return DEFAULT_PROVIDER_STREAM_RETRY_TIMEOUT_MS;
	}

	/**
	 * Idle timeout for the agent loop's provider event reader. Defaults to
	 * httpIdleTimeoutMs so streams that stop delivering events (e.g. a
	 * connection that silently died after a network change) fail with a
	 * retryable idle-timeout error instead of hanging the session forever.
	 * `retry.provider.timeoutMs` overrides it; an httpIdleTimeoutMs of 0
	 * ("disabled") disables the reader guard as well.
	 */
	getAgentStreamIdleTimeoutMs(): number | undefined {
		const providerTimeoutMs = this.settings.retry?.provider?.timeoutMs;
		if (providerTimeoutMs !== undefined) {
			return providerTimeoutMs;
		}
		const httpIdleTimeoutMs = this.getHttpIdleTimeoutMs();
		return httpIdleTimeoutMs === 0 ? undefined : httpIdleTimeoutMs;
	}

	/**
	 * Bound on the time to the FIRST provider stream event. Providers only emit
	 * their first event once the HTTP response begins, so a dead upstream that
	 * accepts the request but never answers is otherwise bounded only by the
	 * idle timeout (default 5 minutes) — long enough to make a session feel
	 * permanently stuck. `retry.provider.streamStartTimeoutMs` overrides the
	 * 300s default (0 disables). The default never exceeds the idle timeout and
	 * is disabled together with a disabled idle guard.
	 */
	getAgentStreamStartTimeoutMs(): number | undefined {
		const explicit = this.settings.retry?.provider?.streamStartTimeoutMs;
		if (explicit !== undefined) {
			return explicit > 0 ? explicit : undefined;
		}
		const idleTimeoutMs = this.getAgentStreamIdleTimeoutMs();
		if (idleTimeoutMs === undefined) {
			return undefined;
		}
		return Math.min(DEFAULT_STREAM_START_TIMEOUT_MS, idleTimeoutMs);
	}

	/**
	 * Cap on keep-alive-only silence. While a provider keeps sending bytes (SSE pings, comment keep-alives) the
	 * start and idle bounds do not end the request; this bounds how long that may last without any assistant
	 * event. `retry.provider.keepAliveTimeoutMs` overrides the 15-minute default; 0 disables the cap.
	 */
	getAgentStreamKeepAliveTimeoutMs(): number | undefined {
		const explicit = this.settings.retry?.provider?.keepAliveTimeoutMs;
		if (explicit !== undefined) {
			return explicit > 0 ? explicit : undefined;
		}
		return DEFAULT_STREAM_KEEP_ALIVE_TIMEOUT_MS;
	}

	/**
	 * Bound on a provider request that receives no bytes at all, enforced on routes known to send keep-alives.
	 * `retry.provider.transportSilenceTimeoutMs` overrides the 60-second default; 0 disables it.
	 */
	getAgentTransportSilenceTimeoutMs(): number | undefined {
		const explicit = this.settings.retry?.provider?.transportSilenceTimeoutMs;
		if (explicit !== undefined) {
			return explicit > 0 ? explicit : undefined;
		}
		return DEFAULT_TRANSPORT_SILENCE_TIMEOUT_MS;
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? false;
	}

	getSmoothStreaming(): boolean {
		return this.settings.smoothStreaming ?? true;
	}

	getSmoothStreamingFps(): number {
		const fps = this.settings.smoothStreamingFps;
		if (typeof fps !== "number" || !Number.isFinite(fps)) {
			return 60;
		}
		return Math.min(120, Math.max(30, fps));
	}

	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? false;
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return process.platform === "win32" ? "notepad" : "nano";
	}

	setHideThinkingBlock(hide: boolean): void {
		this.globalSettings.hideThinkingBlock = hide;
		this.markModified("hideThinkingBlock");
		this.save();
	}

	setSmoothStreaming(enabled: boolean): void {
		this.globalSettings.smoothStreaming = enabled;
		this.markModified("smoothStreaming");
		this.save();
	}

	setSmoothStreamingFps(fps: number): void {
		this.globalSettings.smoothStreamingFps = fps;
		this.markModified("smoothStreamingFps");
		this.save();
	}

	setShowCacheMissNotices(show: boolean): void {
		this.globalSettings.showCacheMissNotices = show;
		this.markModified("showCacheMissNotices");
		this.save();
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : false;
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	getTipsEnabled(): boolean {
		return this.settings.tips ?? true;
	}

	getReducedMotion(): boolean {
		return this.settings.reducedMotion ?? false;
	}

	getTipsHistory(): Record<string, number> {
		const history = this.settings.tipsHistory;
		if (typeof history !== "object" || history === null || Array.isArray(history)) {
			return {};
		}
		return { ...history };
	}

	setTipsHistory(history: Record<string, number>): void {
		this.globalSettings.tipsHistory = history;
		this.markModified("tipsHistory");
		this.save();
	}

	setTipShown(tipId: string, timestamp: number): void {
		const history = this.getTipsHistory();
		history[tipId] = timestamp;
		this.globalSettings.tipsHistory = history;
		this.markModified("tipsHistory", tipId);
		this.save();
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	getBashRedactSecretsInOutput(): boolean {
		return this.settings.tools?.bash?.redactSecretsInOutput === true;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.globalSettings.collapseChangelog = collapse;
		this.markModified("collapseChangelog");
		this.save();
	}

	getEnableInstallTelemetry(): boolean {
		return this.settings.enableInstallTelemetry ?? true;
	}

	setEnableInstallTelemetry(enabled: boolean): void {
		this.globalSettings.enableInstallTelemetry = enabled;
		this.markModified("enableInstallTelemetry");
		this.save();
	}

	getEnableSessionShare(): boolean {
		return this.settings.enableSessionShare ?? true;
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? false;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled && !this.globalSettings.trackingId) {
			this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	/**
	 * Stable ID of this installation, e.g. sent to OpenAI as its agent host ID.
	 * Created on first use, and replaced when the stored value is not a v4 UUID (Sign in with ChatGPT refuses any
	 * other shape). Project settings are ignored so a committed project settings file cannot give every clone the
	 * same ID. The standalone `pi-ai` CLI keeps its own ID under `~/.senpi/ai/device-id` on purpose: it is a
	 * separate package that loads no coding-agent settings, so it registers as a separate installation (senpi#5107).
	 */
	getOrCreateDeviceId(): string {
		const stored = this.globalSettings.deviceId;
		if (typeof stored === "string" && UUID_V4.test(stored)) return stored;
		const deviceId = randomUUID();
		this.globalSettings.deviceId = deviceId;
		this.markModified("deviceId");
		this.save();
		return deviceId;
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	getDisabledBuiltinExtensions(): string[] {
		return [...(this.settings.disabledBuiltinExtensions ?? [])];
	}

	getEnabledBuiltinExtensions(): string[] | undefined {
		return this.settings.enabledBuiltinExtensions ? [...this.settings.enabledBuiltinExtensions] : undefined;
	}

	setPackages(packages: PackageSource[]): void {
		this.globalSettings.packages = packages;
		this.markModified("packages");
		this.save();
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensions", (settings) => {
			settings.extensions = paths;
		});
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const imageSetting = terminal?.images;
		const imageOverride = imageSetting !== undefined ? imageSetting : envValue("IMAGE_PROTOCOL")?.toLowerCase();
		const trueColorSetting = terminal?.trueColor;
		const trueColorOverride = trueColorSetting !== undefined ? trueColorSetting : envValue("TRUE_COLOR");
		const hyperlinksSetting = terminal?.hyperlinks;
		const hyperlinksOverride = hyperlinksSetting !== undefined ? hyperlinksSetting : envValue("HYPERLINKS");
		return {
			...(imageOverride === "kitty" || imageOverride === "iterm2"
				? { images: imageOverride }
				: imageOverride === false || imageOverride === "none" || imageOverride === "0"
					? { images: null }
					: {}),
			...(typeof trueColorOverride === "boolean"
				? { trueColor: trueColorOverride }
				: trueColorOverride === "1" || trueColorOverride === "0"
					? { trueColor: trueColorOverride === "1" }
					: {}),
			...(typeof hyperlinksOverride === "boolean"
				? { hyperlinks: hyperlinksOverride }
				: hyperlinksOverride === "1" || hyperlinksOverride === "0"
					? { hyperlinks: hyperlinksOverride === "1" }
					: {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return 60;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getTerminalMouse(): TerminalMouseMode {
		const value = this.settings.terminal?.mouse;
		return isTerminalMouseMode(value) ? value : "whilePending";
	}

	setTerminalMouse(mouse: TerminalMouseMode): void {
		if (!isTerminalMouseMode(mouse)) throw new TypeError("Invalid terminal.mouse");
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal.mouse = mouse;
		this.markModified("terminal", "mouse");
		this.save();
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		return envValue("CLEAR_ON_SHRINK") === "1";
	}

	setClearOnShrink(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "fullscreen" ? "fullscreen" : "regular";
	}

	setTuiMode(mode: TuiMode): void {
		this.globalSettings.tuiMode = mode;
		this.markModified("tuiMode");
		this.save();
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint" ? "resume-hint" : "transcript";
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.globalSettings.fullscreenExitOutput = output;
		this.markModified("fullscreenExitOutput");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? true;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.globalSettings.fullscreenCopyOnSelect = enabled;
		this.markModified("fullscreenCopyOnSelect");
		this.save();
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: "auto";
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.globalSettings.fullscreenWheelScrollLines =
			lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines)));
		this.markModified("fullscreenWheelScrollLines");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}

	setImageAutoResize(enabled: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	getMaxHistoricalImages(): number | undefined {
		const value = this.settings.images?.maxHistoricalImages;
		return Number.isInteger(value) && value !== undefined && value >= 0 ? value : undefined;
	}

	setBlockImages(blocked: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	getRecommendedModels(): string[] | undefined {
		return this.settings.recommendedModels ? [...this.settings.recommendedModels] : undefined;
	}

	getFavoriteModels(): string[] | undefined {
		return this.settings.favoriteModels;
	}

	setFavoriteModels(patterns: string[] | undefined): void {
		this.globalSettings.favoriteModels = patterns;
		this.markModified("favoriteModels");
		this.save();
	}

	/** The resolved `defaultTools` selection, or undefined when no settings layer sets it. */
	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		return resolveDefaultTools(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : []);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? "tree";
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : "default";
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? envValue("HARDWARE_CURSOR") === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : 1;
	}

	setOutputPad(padding: 0 | 1): void {
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : "streaming";
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}
}
