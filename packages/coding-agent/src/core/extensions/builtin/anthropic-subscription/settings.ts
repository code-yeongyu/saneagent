import { projectTrustFilePath } from "../../../project-executable-settings.ts";
import { getAgentDir } from "../../../../config.ts";
import { getFileContentRevision } from "../../../../utils/paths.ts";
import type { InstructionScope } from "../../../instruction-scope.ts";
import { type AccountStrategy, parseAccountStrategy } from "../../../credential-pool/selection-order.ts";
import { getSettingsPath, type Settings, SettingsManager } from "../../../settings-manager.ts";
import type { SettingSource } from "./sdk-boundary.ts";
import { requireAnthropicSubscriptionCwd } from "./session-cwd.ts";

export type AnthropicSubscriptionSystemPromptMode = "preset-append" | "full" | "override";
export type AnthropicSubscriptionResumeMode = "auto" | "off";
export type AnthropicSubscriptionTokenInjection = "oauth-slots" | "config-dir" | "ambient";
/** Who compacts a resident lane: senpi's compaction stack (default) or the Claude Agent SDK's native auto-compact. */
export type AnthropicSubscriptionCompactionOwner = "senpi" | "sdk";

/**
 * How a cold seed re-sends the history: `frames` seeds it as native turns of a resumed Claude Code transcript
 * (senpi#1977); `flat` sends the legacy single `<conversation_history>` user message.
 */
export type AnthropicSubscriptionColdSeedReplay = "frames" | "flat";

export function resolveColdSeedReplay(
	settings: Pick<AnthropicSubscriptionProviderSettings, "coldSeedReplay">,
): AnthropicSubscriptionColdSeedReplay {
	return settings.coldSeedReplay ?? "frames";
}

/** The one place the default lives: senpi owns compaction unless `compactionOwner: "sdk"` opts out. */
export function resolveCompactionOwner(
	settings: Pick<AnthropicSubscriptionProviderSettings, "compactionOwner">,
): AnthropicSubscriptionCompactionOwner {
	return settings.compactionOwner ?? "senpi";
}

export interface AnthropicSubscriptionProviderSettings {
	/**
	 * Explicit opt-in for the ambient (host Claude CLI) auth lane. Absent means
	 * false: a logged-in host CLI alone never makes this provider available,
	 * because that would silently spend the user's Claude subscription. Stored
	 * accounts and `CLAUDE_CODE_OAUTH_TOKEN*` are themselves explicit opt-ins
	 * and stay available without this flag.
	 */
	readonly enabled?: boolean;
	readonly appendSystemPrompt?: boolean;
	readonly systemPromptMode?: AnthropicSubscriptionSystemPromptMode;
	readonly systemPromptFile?: string;
	readonly resumeMode?: AnthropicSubscriptionResumeMode;
	readonly settingSources?: SettingSource[];
	readonly strictMcpConfig?: boolean;
	readonly pinnedAccount?: string;
	/** Allow automatic switching to another managed account after failure. Defaults to true. */
	readonly accountFallback?: boolean;
	readonly accountStrategy?: AccountStrategy;
	/** Break new-session weekly-usage ties toward capacity that resets within 24 hours. Defaults to false. */
	readonly weeklyResetTieBreak?: boolean;
	readonly tokenInjection?: AnthropicSubscriptionTokenInjection;
	readonly compactionOwner?: AnthropicSubscriptionCompactionOwner;
	readonly coldSeedReplay?: AnthropicSubscriptionColdSeedReplay;
	readonly claudeAiConnectors?: boolean;
}

export function resolveClaudeAiConnectorsEnabled(
	settings: Pick<AnthropicSubscriptionProviderSettings, "claudeAiConnectors">,
): boolean {
	return settings.claudeAiConnectors === true;
}

export type ResolvedSystemPromptMode = {
	mode: AnthropicSubscriptionSystemPromptMode;
	source: string;
	conflict: boolean;
};

type SettingsWithAnthropicSubscriptionProvider = Settings & {
	// The canonical key after the provider rename (senpi#1989); the legacy key is
	// still read for two releases for settings that predate the migration.
	anthropicSubscriptionProvider?: unknown;
	claudeSdkOauthProvider?: unknown;
};

type Environment = Readonly<Record<string, string | undefined>>;

const systemPromptModeSources = new WeakMap<AnthropicSubscriptionProviderSettings, "env">();

/** Which layer set `resumeMode`: the environment variable, project settings, or global settings. */
export type ResumeModeSource = "env" | "project" | "global";
const resumeModeSources = new WeakMap<AnthropicSubscriptionProviderSettings, ResumeModeSource>();

/** The layer that set `resumeMode`; settings built outside the loader report "global". */
export function resumeModeSource(settings: AnthropicSubscriptionProviderSettings): ResumeModeSource {
	return resumeModeSources.get(settings) ?? "global";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettingSources(value: unknown): SettingSource[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every((source) => source === "user" || source === "project" || source === "local")) {
		return undefined;
	}
	return [...value];
}

function parseEnvironmentSettingSources(value: string | undefined): SettingSource[] | undefined {
	if (value === undefined) return undefined;
	if (value === "") return [];
	return parseSettingSources(value.split(",").map((source) => source.trim()));
}

function parseSystemPromptMode(value: unknown): AnthropicSubscriptionSystemPromptMode | undefined {
	return value === "preset-append" || value === "full" || value === "override" ? value : undefined;
}

function parseResumeMode(value: unknown): AnthropicSubscriptionResumeMode | undefined {
	return value === "auto" || value === "off" ? value : undefined;
}

function parseTokenInjection(value: unknown): AnthropicSubscriptionTokenInjection | undefined {
	return value === "oauth-slots" || value === "config-dir" || value === "ambient" ? value : undefined;
}

function parseCompactionOwner(value: unknown): AnthropicSubscriptionCompactionOwner | undefined {
	return value === "senpi" || value === "sdk" ? value : undefined;
}

function parseColdSeedReplay(value: unknown): AnthropicSubscriptionColdSeedReplay | undefined {
	return value === "frames" || value === "flat" ? value : undefined;
}

function parseEnvironmentBoolean(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	switch (value.toLowerCase()) {
		case "1":
		case "true":
			return true;
		case "0":
		case "false":
			return false;
		default:
			return undefined;
	}
}

function parseNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseProviderSettings(value: unknown): AnthropicSubscriptionProviderSettings {
	if (!isRecord(value)) return {};
	const enabled = typeof value.enabled === "boolean" ? value.enabled : undefined;
	const appendSystemPrompt = typeof value.appendSystemPrompt === "boolean" ? value.appendSystemPrompt : undefined;
	const systemPromptMode = parseSystemPromptMode(value.systemPromptMode);
	const systemPromptFile = parseNonEmptyString(value.systemPromptFile);
	const resumeMode = parseResumeMode(value.resumeMode);
	const settingSources = parseSettingSources(value.settingSources);
	const strictMcpConfig = typeof value.strictMcpConfig === "boolean" ? value.strictMcpConfig : undefined;
	const pinnedAccount = parseNonEmptyString(value.pinnedAccount);
	const accountFallback = typeof value.accountFallback === "boolean" ? value.accountFallback : undefined;
	const accountStrategy = parseAccountStrategy(value.accountStrategy, "anthropicSubscriptionProvider.accountStrategy");
	const weeklyResetTieBreak = typeof value.weeklyResetTieBreak === "boolean" ? value.weeklyResetTieBreak : undefined;
	const tokenInjection = parseTokenInjection(value.tokenInjection);
	const compactionOwner = parseCompactionOwner(value.compactionOwner);
	const coldSeedReplay = parseColdSeedReplay(value.coldSeedReplay);
	const claudeAiConnectors = typeof value.claudeAiConnectors === "boolean" ? value.claudeAiConnectors : undefined;
	return {
		...(coldSeedReplay !== undefined ? { coldSeedReplay } : {}),
		...(enabled !== undefined ? { enabled } : {}),
		...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
		...(systemPromptMode !== undefined ? { systemPromptMode } : {}),
		...(systemPromptFile !== undefined ? { systemPromptFile } : {}),
		...(resumeMode !== undefined ? { resumeMode } : {}),
		...(settingSources !== undefined ? { settingSources } : {}),
		...(strictMcpConfig !== undefined ? { strictMcpConfig } : {}),
		...(pinnedAccount !== undefined ? { pinnedAccount } : {}),
		...(accountFallback !== undefined ? { accountFallback } : {}),
		...(accountStrategy !== undefined ? { accountStrategy } : {}),
		...(weeklyResetTieBreak !== undefined ? { weeklyResetTieBreak } : {}),
		...(tokenInjection !== undefined ? { tokenInjection } : {}),
		...(compactionOwner !== undefined ? { compactionOwner } : {}),
		...(claudeAiConnectors !== undefined ? { claudeAiConnectors } : {}),
	};
}

function parseEnvironmentSettings(environment: Environment): AnthropicSubscriptionProviderSettings {
	const enabled = parseEnvironmentBoolean(environment.SENPI_CLAUDE_SDK_OAUTH_ENABLED);
	const systemPromptMode = parseSystemPromptMode(environment.SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_MODE);
	const systemPromptFile = parseNonEmptyString(environment.SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_FILE);
	const resumeMode = parseResumeMode(environment.SENPI_CLAUDE_SDK_OAUTH_RESUME);
	const tokenInjection = parseTokenInjection(environment.SENPI_CLAUDE_SDK_OAUTH_TOKEN_INJECTION);
	const settingSources = parseEnvironmentSettingSources(environment.SENPI_CLAUDE_SDK_OAUTH_SETTING_SOURCES);
	const pinnedAccount = parseNonEmptyString(environment.SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT);
	const accountFallback = parseEnvironmentBoolean(environment.SENPI_CLAUDE_SDK_OAUTH_ACCOUNT_FALLBACK);
	const compactionOwner = parseCompactionOwner(environment.SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER);
	const coldSeedReplay = parseColdSeedReplay(environment.SENPI_CLAUDE_SDK_OAUTH_REPLAY);
	const claudeAiConnectors = parseEnvironmentBoolean(environment.SENPI_CLAUDE_SDK_OAUTH_CLAUDEAI_CONNECTORS);
	return {
		...(coldSeedReplay !== undefined ? { coldSeedReplay } : {}),
		...(enabled !== undefined ? { enabled } : {}),
		...(systemPromptMode !== undefined ? { systemPromptMode } : {}),
		...(systemPromptFile !== undefined ? { systemPromptFile } : {}),
		...(resumeMode !== undefined ? { resumeMode } : {}),
		...(tokenInjection !== undefined ? { tokenInjection } : {}),
		...(settingSources !== undefined ? { settingSources } : {}),
		...(pinnedAccount !== undefined ? { pinnedAccount } : {}),
		...(accountFallback !== undefined ? { accountFallback } : {}),
		...(compactionOwner !== undefined ? { compactionOwner } : {}),
		...(claudeAiConnectors !== undefined ? { claudeAiConnectors } : {}),
	};
}

export function resolveSystemPromptMode(settings: AnthropicSubscriptionProviderSettings): ResolvedSystemPromptMode {
	if (settings.systemPromptMode !== undefined) {
		return {
			mode: settings.systemPromptMode,
			source: systemPromptModeSources.get(settings) ?? "setting",
			conflict: settings.appendSystemPrompt !== undefined,
		};
	}
	if (settings.appendSystemPrompt !== undefined) {
		return {
			mode: settings.appendSystemPrompt ? "full" : "preset-append",
			source: "legacy",
			conflict: false,
		};
	}
	return { mode: "full", source: "default", conflict: false };
}

/** Load the provider block with env values taking precedence over project and global values. */
export function loadAnthropicSubscriptionProviderSettings(
	settingsManager: SettingsManager,
	environment: Environment = process.env,
): AnthropicSubscriptionProviderSettings {
	const global = settingsManager.getGlobalSettings() as SettingsWithAnthropicSubscriptionProvider;
	const project = settingsManager.getProjectSettings() as SettingsWithAnthropicSubscriptionProvider;
	const environmentSettings = parseEnvironmentSettings(environment);
	const projectSettings = parseProviderSettings(
		project.anthropicSubscriptionProvider ?? project.claudeSdkOauthProvider,
	);
	const settings = {
		...parseProviderSettings(global.anthropicSubscriptionProvider ?? global.claudeSdkOauthProvider),
		...projectSettings,
		...environmentSettings,
	};
	if (environmentSettings.systemPromptMode !== undefined) systemPromptModeSources.set(settings, "env");
	if (settings.resumeMode !== undefined) {
		resumeModeSources.set(
			settings,
			environmentSettings.resumeMode !== undefined
				? "env"
				: projectSettings.resumeMode !== undefined
					? "project"
					: "global",
		);
	}
	return settings;
}

function settingsFingerprint(path: string): string {
	return getFileContentRevision(path) ?? "missing";
}

let cachedAnthropicSubscriptionManager: { cwd: string; key: string; manager: SettingsManager } | undefined;

/** The settings manager for a session's cwd under the caller's decided trust, cached by (cwd, trust, content revisions). */
function settingsManagerFor(
	sessionCwd: string,
	projectTrusted: boolean,
): { readonly manager: SettingsManager; readonly agentDir: string } {
	const cwd = requireAnthropicSubscriptionCwd(sessionCwd);
	// fallbackEligible() calls this per candidate probe; cache the manager by
	// (cwd, settings content revision) and re-apply env live to avoid locked disk reads.
	const agentDir = getAgentDir();
	const key = `${cwd}|${projectTrusted ? "trusted" : "untrusted"}|${settingsFingerprint(getSettingsPath(cwd, agentDir, "global"))}|${settingsFingerprint(
		getSettingsPath(cwd, agentDir, "project"),
	)}|${settingsFingerprint(projectTrustFilePath(agentDir))}`;
	let settingsManager =
		cachedAnthropicSubscriptionManager?.cwd === cwd && cachedAnthropicSubscriptionManager.key === key
			? cachedAnthropicSubscriptionManager.manager
			: undefined;
	if (!settingsManager) {
		settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		cachedAnthropicSubscriptionManager = { cwd, key, manager: settingsManager };
	}
	return { manager: settingsManager, agentDir };
}

/**
 * Load settings from Senpi's configured global and project settings.json paths. Project settings count only when
 * `projectTrusted` (the caller's decided trust); a caller with no trust source passes false.
 */
export function loadAnthropicSubscriptionProviderSettingsFromDisk(
	sessionCwd: string,
	projectTrusted: boolean,
): AnthropicSubscriptionProviderSettings {
	return loadAnthropicSubscriptionProviderSettings(settingsManagerFor(sessionCwd, projectTrusted).manager);
}

/** Where the user's own instructions may come from for this session (omo#15455): the env, then the user's settings. */
export function loadInstructionScopeFromDisk(sessionCwd: string, projectTrusted: boolean): InstructionScope {
	const { manager, agentDir } = settingsManagerFor(sessionCwd, projectTrusted);
	return manager.getInstructionScope(agentDir);
}
