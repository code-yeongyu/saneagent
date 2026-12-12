// allow: SIZE_OK - CLI coordinator is pre-existing oversized glue; a full main split needs behavior-locked follow-up coverage.
/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type ImageContent, modelsAreEqual } from "@earendil-works/pi-ai";
import { setCapabilityOverrides } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { type Args, type Mode, normalizeSessionName, parseArgs, printHelp, resolveSessionRuntime } from "./cli/args.ts";
import { runAuthCheck } from "./cli/auth-check.ts";
import {
	type AuthCommand,
	AuthCommandError,
	getAuthCommandName,
	getAuthCommandUsage,
	isAuthCommandHelp,
	parseAuthCommand,
	printAuthCommandHelp,
} from "./cli/auth-command.ts";
import { movedSessionToContinue } from "./cli/continue-moved.ts";
import { resolveCredentialForPrint } from "./cli/credential-print.ts";
import { classifyInvocation, firstTokenMetaRequest } from "./cli/invocation-class.ts";
import { LAUNCH_KEY_FAILED_EXIT_CODE, LaunchKeyError, readLaunchKey } from "./cli/launch-key.ts";
import { createModelListingServices, resolveCliPaths } from "./cli/model-listing.ts";
import { sessionFlagRefusal } from "./cli/session-flag-refusal.ts";
import { chooseCrossProjectAction, confirmSameRepositoryRebind } from "./cli/cross-project-session.ts";
import {
	dispatchConfigCommand,
	dispatchHostCommand,
	dispatchPackageCommand,
	dispatchScheduleCommand,
} from "./cli/deferred-commands.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { resolveHelpExtensionFlags } from "./cli/help-extension-flags.ts";
import { helpFlagsScope, isPlainHelpRequest, resolveHelpProjectTrust } from "./cli/help-fast-path.ts";
import { writeHelpFlagsCache } from "./cli/help-flags-cache.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { listModels } from "./cli/list-models.ts";
import { isModelsDiscoverCommand, runModelsDiscoverCommand } from "./cli/models-command.ts";
import { printPromptSizes } from "./cli/print-prompt-sizes.ts";
import { exportSessionHtml } from "./engine/queries.ts";
import { pipedStdinOptions } from "./cli/piped-stdin-options.ts";
import { exitAfterOutput, printThenExit } from "./cli/print-then-exit.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import { heldSessionAttachPlan } from "./cli/held-session-attach.ts";
import { admitStartupSession, prepareSessionOpening, SESSION_HELD_EXIT_CODE } from "./cli/session-opening.ts";
import {
	createStartupLoadingIndicator,
	pauseIndicatorDuringPrompts,
	shouldShowStartupLoadingIndicator,
} from "./cli/startup-loading-indicator.ts";
import { shouldRunFirstTimeSetup, showFirstTimeSetup, showStartupSelector } from "./cli/startup-ui.ts";
import { resolveToolRuntime, type ToolRuntimeKind } from "./cli/tool-runtime.ts";
import {
	APP_NAME,
	DISPLAY_VERSION,
	ENV_SESSION_DIR,
	expandTildePath,
	getAgentDir,
	getInstallPackageDir,
} from "./config.ts";
import {
	applyRetryFallbackProfile,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "./core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import { envValue } from "./core/brand.ts";
import { ModelUsabilityBudgetError } from "./core/extensions/builtin/compaction/model-usability-budget.ts";
import { resolveMovedPath } from "./core/extensions/builtin/moved-path-guard/resolve.ts";
import type { InlineExtension } from "./core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { installMemoryReportSignal } from "./core/memory-report/memory-report-write.ts";
import {
	getModelNarrowingPatterns,
	resolveCliModel,
	resolveModelScope,
	type ScopedModel,
} from "./core/model-resolver.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import { recordOpenerRefusal, refusesApprovals } from "./core/opener-approvals.ts";
import { markMovedSessions, movedHereSessionToContinue, withMovedSessions } from "./core/moved-sessions.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import { recordProcessLifetime } from "./core/process-crash-record.ts";
import {
	type AppMode,
	presetTrustsProject,
	projectTrustBasisOf,
	resolveProjectTrusted,
	startupProjectTrusted,
} from "./core/project-trust.ts";
import { resolveResumeTarget } from "./core/resume-target.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./core/session-cwd.ts";
import { sessionExtensionFlagValues } from "./core/session-extension-flags.ts";
import { grantedResourceLoaderOptions } from "./core/session-grants.ts";
import { SessionManager, sessionFileNameId } from "./core/session-manager.ts";
import { personaToolsUnsupported, withSessionPersona } from "./core/session-persona.ts";
import { durableSessionPersona } from "./core/session-persona-record.ts";
import { classifySessionRepository, readSessionCwd, rebindSessionFile } from "./core/session-rebind.ts";
import { collectSettingsDiagnosticsWithContext } from "./core/settings-diagnostics.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { startSubscriptionUsagePolling } from "./core/subscription-limits/usage-poller.ts";
import { type ClampedThinkingSelection, formatThinkingClampWarning } from "./core/thinking-levels.ts";
import { startOpenTimer } from "./core/open-timing.ts";
import { armStartupStallNotice, isStdioRpcLaunch, RPC_STARTUP_STALL_DEADLINE_MS } from "./core/startup-stall-notice.ts";
import { lastTimedPhase, printTimings, recordTiming, resetTimings, time } from "./core/timings.ts";
import {
	getSavedProjectTrustState,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
} from "./core/trust-manager.ts";
import { builtInExtensions } from "./extensions/index.ts";
import { getFromSourceRealConfigWarning } from "./from-source-config-guard.ts";
import { legacyPiEditStartupNotice } from "./legacy-pi-edits.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import { takePresenterAccountAuthority } from "./presenter-authority-slot.ts";
import { takeProgramResumeToken } from "./core/program-resume-token.ts";
import { initTheme, stopThemeWatcher } from "./modes/interactive/theme/theme.ts";
import { runPrintMode } from "./modes/print-mode.ts";
import { startHostChildReaper } from "./modes/rpc/child-reaper.ts";
import { AUTO_TITLE_SESSIONS_CAPABILITY, parseClientCapabilities } from "./modes/rpc/custom-capability.ts";
import type { PreparableRuntimeFactory } from "./modes/rpc/host-warm.ts";
import { completeCompactFactory } from "./modes/rpc/compact-runtime-factory.ts";
import { dispatchInternalSupervisor } from "./modes/rpc/supervisor-route.ts";
import { normalizePath, resolvePath } from "./utils/paths.ts";
import { readPipedStdin } from "./utils/piped-stdin.ts";
import { ensureAgentDir } from "./utils/ensure-agent-dir.ts";
import { cleanupWindowsSelfUpdateQuarantine } from "./utils/windows-self-update.ts";
import { setLaunchProjectTrustOverride } from "./core/session-project-trust.ts";

const EXTENSION_LOAD_FAILURE_HINT = `Hint: Start without extensions using "${APP_NAME} -ne".`;

/**
 * Auth problems for a run's diagnostics. Each credential notice appears once per process; with
 * `persistSeen` (a run a person reads) it is also recorded as seen, so later runs stay quiet until
 * the problem changes (senpi#3486).
 */
export async function collectAuthDiagnostics(
	authStorage: AuthStorage,
	context: string,
	options: { persistSeen: boolean },
): Promise<AgentSessionRuntimeDiagnostic[]> {
	await authStorage.settleLoad();
	// Notices first: recording them as seen can fail, and that failure is an auth error to drain here (senpi#3499).
	const notices = authStorage.takePendingNotices(options).map((notice) => notice.message);
	return [...authStorage.drainErrors().map((error) => error.message), ...notices].map((message) => ({
		type: "warning",
		message: `(${context}, auth storage) ${message}`,
	}));
}

/** The TUI shows auth problems at startup; credential notices are marked seen once painted (senpi#3486, #3499). */
export async function interactiveAuthNotices(
	authStorage: AuthStorage,
): Promise<{ messages: string[]; markSeen: () => readonly string[] }> {
	await authStorage.settleLoad();
	const pending = authStorage.takePendingNotices({ persistSeen: false });
	// Nothing to paint: drop stale seen ids now, since markSeen only runs after a notice is painted (senpi#3499).
	if (pending.length === 0) authStorage.markNoticesSeen([]);
	return {
		messages: [
			...authStorage.drainErrors().map((error) => error.message),
			...pending.map((notice) => notice.message),
		],
		// A failed seen-file write is recorded as an auth error; it goes back to the TUI to show (senpi#3499).
		markSeen: () => {
			authStorage.markNoticesSeen(pending.map((notice) => notice.id));
			return authStorage.drainErrors().map((error) => error.message);
		},
	};
}

export function collectExtensionLoadDiagnostics(
	errors: readonly { path: string; error: string }[],
): AgentSessionRuntimeDiagnostic[] {
	return errors.map(({ path, error }) => ({
		type: "warning",
		message: `Failed to load extension "${path}": ${error}`,
	}));
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

/**
 * Interactive launches auto-title by default. RPC clients can opt in through
 * `auto_title_sessions`; every other non-interactive app mode opts in with
 * `--auto-title-sessions`. A per-session `open_session.auto_title`, when present,
 * replaces that host-wide decision for that session only. Sessions resumed with
 * existing context messages are never retitled, whatever the mode, capability,
 * flag, or per-session override.
 */
export function resolveAutoTitleSessions(
	appMode: AppMode,
	parsed: Args,
	hasContextMessages: boolean,
	clientCapabilities: readonly string[] = parseClientCapabilities(envValue("RPC_CLIENT_CAPABILITIES")),
	sessionAutoTitle?: boolean,
): boolean {
	if (hasContextMessages) return false;
	if (sessionAutoTitle !== undefined) return sessionAutoTitle;
	return (
		appMode === "interactive" ||
		parsed.autoTitleSessions === true ||
		(appMode === "rpc" && clientCapabilities.includes(AUTO_TITLE_SESSIONS_CAPABILITY))
	);
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return (
		!parsed.print &&
		parsed.mode === undefined &&
		(parsed.help === true || parsed.listModels !== undefined || parsed.listTips === true)
	);
}

async function runAuthCommand(args: string[]): Promise<boolean> {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}

	let command: AuthCommand | undefined;
	try {
		command = parseAuthCommand(args);
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to parse auth command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;

	const parsed = parseArgs(command.args);
	if (parsed.unknownFlags.size > 0) {
		const option = parsed.unknownFlags.keys().next().value;
		console.error(chalk.red(`Unknown option --${option} for "${getAuthCommandName(command.kind)}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getAuthCommandUsage(command.kind)}".`));
		process.exitCode = 1;
		return true;
	}
	try {
		if (parsed.diagnostics.length > 0) {
			throw new AuthCommandError(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		if (command.kind !== "check") {
			const signal = AbortSignal.timeout(15_000);
			const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
			const credential = await resolveCredentialForPrint(
				parsed,
				modelRuntime,
				command.kind,
				command.minExpiryMs,
				signal,
			);
			process.stdout.write(`${credential}\n`);
			return true;
		}

		const {
			result,
			accounts = [],
			credential,
		} = await runAuthCheck(parsed, {
			refresh: !command.noRefresh,
			json: command.json,
			credential: command.credentials,
		});
		const output = command.json
			? JSON.stringify({ ...result, accounts, ...(credential ? { credentials: credential } : {}) })
			: (credential ?? result.status);
		process.stdout.write(`${output}\n`);
		process.exitCode = result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to resolve credential";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = command.kind === "check" ? 2 : 1;
	}
	return true;
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialTitlePrompt?: string;
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string; path?: string }; // Not found anywhere; `path` is the missing file a path argument named

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
async function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): Promise<{ type: "local"; path: string } | undefined> {
	const localSessions = sessionDir ? await SessionManager.listAll(sessionDir) : await SessionManager.list(cwd);
	// The id a file name carries counts too: a session named after it must not get a second file under that id.
	const localMatch =
		localSessions.find((s) => s.id === sessionId) ??
		localSessions.find((s) => sessionFileNameId(s.path) === sessionId);
	return localMatch ? { type: "local", path: localMatch.path } : undefined;
}

/** Header id first, then the id the file name carries (what a resume hint printed), then an id prefix. */
function findSessionByIdOrFileName<T extends { id: string; path: string }>(sessions: T[], arg: string): T | undefined {
	return (
		sessions.find((s) => s.id === arg) ??
		sessions.find((s) => sessionFileNameId(s.path) === arg) ??
		sessions.find((s) => s.id.startsWith(arg))
	);
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// A file path must name an existing file: the session manager would start a new session at a missing one (senpi#2889).
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		const path = resolvePath(sessionArg, cwd);
		return existsSync(path) ? { type: "path", path } : { type: "not_found", arg: sessionArg, path };
	}

	// Try to match as session ID in current project first
	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatch = findSessionByIdOrFileName(localSessions, sessionArg);

	if (localMatch) {
		return { type: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const allSessions = await SessionManager.listAll(sessionDir);
	const globalMatch = findSessionByIdOrFileName(allSessions, sessionArg);

	if (globalMatch) {
		return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

function sessionNotFoundMessage(resolved: { arg: string; path?: string }): string {
	return resolved.path === undefined
		? `No session found matching '${resolved.arg}'`
		: `No session file at ${resolved.path}`;
}

/**
 * Prompt user for yes/no confirmation.
 * Resolves false on stdin EOF (Ctrl+D, closed pipe): without the close handler a
 * readline question never settles once the input stream ends, hanging the process.
 */
export async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		let settled = false;
		const settle = (result: boolean): void => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		rl.question(`${message} [y/N] `, (answer) => {
			const normalized = answer.trim().toLowerCase();
			settle(normalized === "y" || normalized === "yes");
			rl.close();
		});
		rl.once("close", () => settle(false));
	});
}

/**
 * Admission of an existing session file before startup loads, migrates, rebinds or runs it: a session another live
 * process runs must not get a second writer (senpi#5756). Forking only reads its source and is not admitted.
 */
/** The command line a terminal start applies to a host-held session it attaches to (senpi#6911). */
interface HeldSessionAttach {
	readonly parsed: Args;
	readonly settingsManager: SettingsManager;
}

async function admitOrExit(sessionFile: string, appMode: AppMode, attach?: HeldSessionAttach): Promise<void> {
	const admission = await admitStartupSession(sessionFile, {
		// Both ends must be a terminal: the attached view draws on stdout, and `> log` keeps the plain refusal.
		canAsk: appMode === "interactive" && process.stdin.isTTY === true && process.stdout.isTTY === true,
		canAttach: attach !== undefined,
		confirm: promptConfirm,
		err: (line) => console.error(line),
	});
	if (typeof admission === "object" && attach !== undefined) {
		// #6059: the session runs on this machine's multi-session host; this terminal follows it there.
		const plan = await heldSessionAttachPlan(attach.parsed, {
			autoResizeImages: attach.settingsManager.getImageAutoResize(),
		});
		if ("refusal" in plan) {
			console.error(chalk.red(`Not opened: ${plan.refusal}`));
			process.exit(1);
		}
		const { runAttachedTui } = await import("./modes/interactive/run-attached-tui.ts");
		try {
			await runAttachedTui({
				address: admission.attach.socket,
				session: admission.attach.sessionId,
				tuiMode: attach.parsed.tuiMode,
				theme: attach.parsed.useTheme,
				startup: plan.startup,
			});
		} catch (error) {
			console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		}
		process.exit(0);
	}
	if (admission !== "open") process.exit(admission === "cancelled" ? 0 : SESSION_HELD_EXIT_CODE);
}

/**
 * Opens a session file the user named or picked. Without an explicit session dir, a session that lives in another
 * app's registered store keeps this folder's own session dir for listing and new sessions (omo-desktop-app#8097).
 */
async function openWithHomeSessionDir(path: string, sessionDir: string | undefined): Promise<SessionManager> {
	const sessionManager = SessionManager.open(path, sessionDir);
	if (sessionDir === undefined) await sessionManager.adoptHomeSessionDir();
	return sessionManager;
}

async function openSessionOrExit(
	path: string,
	appMode: AppMode,
	sessionDir: string | undefined,
	attach: HeldSessionAttach,
): Promise<SessionManager> {
	await admitOrExit(path, appMode, attach);
	try {
		return await openWithHomeSessionDir(path, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function rebindSessionOrExit(
	sourcePath: string,
	cwd: string,
	appMode: AppMode,
	sessionDir?: string,
): Promise<SessionManager> {
	await admitOrExit(sourcePath, appMode);
	try {
		const reboundPath = await rebindSessionFile(sourcePath, cwd, sessionDir);
		console.log(chalk.dim(`Session moved to ${cwd}`));
		return await openWithHomeSessionDir(reboundPath, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function sessionCwdOrUndefined(sessionFile: string): Promise<string | undefined> {
	try {
		return await readSessionCwd(sessionFile);
	} catch {
		return undefined;
	}
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
	appMode: AppMode,
): Promise<SessionManager> {
	const attach: HeldSessionAttach = { parsed, settingsManager };
	if (parsed.spawnedBy && (parsed.session || parsed.resume || parsed.continue || parsed.fork || parsed.rebind)) {
		console.error(chalk.yellow("Warning: --spawned-by is ignored when resuming or forking a session."));
	}
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined || parsed.listTips) {
		return SessionManager.inMemory(cwd, { id: parsed.sessionId, spawnedBy: parsed.spawnedBy });
	}

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				console.error(chalk.red(sessionNotFoundMessage(resolved)));
				process.exit(1);
		}
	}

	if (parsed.rebind) {
		const resolved = await resolveSessionPath(parsed.rebind, cwd, sessionDir);
		if (resolved.type === "not_found") {
			console.error(chalk.red(sessionNotFoundMessage(resolved)));
			process.exit(1);
		}
		const sessionCwd = resolved.type === "global" ? resolved.cwd : await sessionCwdOrUndefined(resolved.path);
		if (resolved.type === "local" || sessionCwd === undefined || resolvePath(sessionCwd) === resolvePath(cwd)) {
			return openSessionOrExit(resolved.path, appMode, sessionDir, attach);
		}
		if ((await classifySessionRepository(resolved.path, sessionCwd, cwd)) === "different") {
			console.error(
				chalk.red(
					`Refusing to rebind: ${cwd} is a different git repository than ${sessionCwd}. Use --fork '${parsed.rebind}' to copy the session into this directory instead.`,
				),
			);
			process.exit(1);
		}
		return rebindSessionOrExit(resolved.path, cwd, appMode, sessionDir);
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return openSessionOrExit(resolved.path, appMode, sessionDir, attach);

			case "global": {
				// Recorded under a folder the OmO desktop moved here: this folder's own session (senpi#2990).
				if (resolved.cwd !== "" && resolvePath(resolveMovedPath(resolved.cwd)) === resolvePath(cwd))
					return openSessionOrExit(resolved.path, appMode, sessionDir, attach);
				// The confirmation blocks on readline, which only an interactive session can
				// answer. Print, JSON, and RPC runs reach here with a TTY attached
				// too (`-p` from a terminal), where the question hangs the process or resolves
				// as "no" on stdin EOF, so they get the exact commands and a non-zero exit.
				const action = await chooseCrossProjectAction({
					sessionArg: parsed.session,
					sessionCwd: resolved.cwd,
					cwd,
					match: await classifySessionRepository(resolved.path, resolved.cwd, cwd),
					interactive: appMode === "interactive",
					confirm: promptConfirm,
					out: (line) => console.log(line),
					err: (line) => console.error(line),
				});
				if (action === "rebind") return rebindSessionOrExit(resolved.path, cwd, appMode, sessionDir);
				if (action === "fork") return forkSessionOrExit(resolved.path, cwd, sessionDir);
				if (action === "abort") console.log(chalk.dim("Aborted."));
				return process.exit(action === "abort" ? 0 : 1);
			}

			case "not_found":
				console.error(chalk.red(sessionNotFoundMessage(resolved)));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		try {
			const { selectSession } = await import("./cli/session-picker.ts");
			const movedOptions = sessionDir === undefined ? {} : { sessionDir };
			const selectedPath = await selectSession(
				(onProgress) => withMovedSessions(SessionManager.list(cwd, sessionDir, onProgress), cwd, movedOptions),
				async (onProgress) => markMovedSessions(await SessionManager.listAll(sessionDir, onProgress), cwd),
				settingsManager,
			);
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			// The resume target may be rebound (moved and rewritten) below, so the picked file is admitted first.
			await admitOrExit(selectedPath, appMode, attach);
			const target = await resolveResumeTarget({
				sessionPath: selectedPath,
				cwd,
				...movedOptions,
				confirm: (selectedCwd) => {
					console.log(chalk.yellow(`Session found in different project: ${selectedCwd}`));
					return confirmSameRepositoryRebind({
						sessionArg: selectedPath,
						cwd,
						confirm: promptConfirm,
						out: (line) => console.log(line),
					});
				},
			}).catch((error: unknown) => {
				console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
				return process.exit(1);
			});
			if (target.rebound) console.log(chalk.dim(`Session moved to ${cwd}`));
			return openWithHomeSessionDir(target.path, sessionDir);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		// A shared session dir matches sessions the OmO desktop moved here in continueRecent. In the default per-folder
		// layout they sit in the old folder's dir: continue the newest of those and the folder's own, in place (senpi#2990).
		const movedHere = sessionDir === undefined ? await movedHereSessionToContinue(cwd) : undefined;
		if (movedHere !== undefined) {
			await admitOrExit(movedHere, appMode, attach);
			return openWithHomeSessionDir(movedHere, sessionDir);
		}
		// Loading the recent session can migrate and rewrite it, so its file is admitted before it is loaded, and the
		// admitted file is the one opened: a second lookup could pick a newer session another process wrote meanwhile
		// and open it unadmitted (senpi#6183).
		const recentPath = SessionManager.recentSessionFile(cwd, sessionDir);
		if (recentPath !== null && existsSync(recentPath)) {
			await admitOrExit(recentPath, appMode, attach);
			return SessionManager.open(recentPath, sessionDir, cwd);
		}
		const recent = SessionManager.create(cwd, sessionDir);
		const movedChoice = await movedSessionToContinue({
			cwd,
			...(sessionDir === undefined ? {} : { sessionDir }),
			interactive: appMode === "interactive",
			confirm: promptConfirm,
			out: (line) => console.log(line),
			err: (line) => console.error(line),
		});
		return movedChoice === undefined ? recent : rebindSessionOrExit(movedChoice, cwd, appMode, sessionDir);
	}

	if (parsed.sessionId) {
		const existingSession = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			if (parsed.spawnedBy)
				console.error(chalk.yellow("Warning: --spawned-by is ignored when resuming an existing session."));
			await admitOrExit(existingSession.path, appMode, attach);
			return openWithHomeSessionDir(existingSession.path, sessionDir);
		}
		console.error(
			chalk.yellow(
				`Warning: No project session found with id '${parsed.sessionId}'; creating a new session with that id.`,
			),
		);
	}

	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId, spawnedBy: parsed.spawnedBy });
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRuntime: ModelRuntime,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			modelRuntime,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error, code: "model_unresolved" });
		}
		if (resolved.model) {
			options.model = resolved.model;
			options.serviceTier = resolved.serviceTier;
			options.initialModelProvenance = "cli";
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				options.thinkingSelection = resolved.thinkingSelection;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRuntime.getModel(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			options.initialModelProvenance = "scoped";
			// Use thinking level from scoped model config if explicitly set
			if (!parsed.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
				options.thinkingSelection = savedInScope.thinkingSelection;
			}
		} else {
			options.model = scopedModels[0].model;
			options.initialModelProvenance = "scoped";
			// Use thinking level from first scoped model if explicitly set
			if (!parsed.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
				options.thinkingSelection = scopedModels[0].thinkingSelection;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
		options.thinkingSelection = { level: parsed.thinking, source: "explicit" };
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
			thinkingSelection: sm.thinkingSelection,
			serviceTier: sm.serviceTier,
		}));
	}

	// API key from CLI - set as a non-persistent runtime override
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<string | undefined> {
	return showStartupSelector(settingsManager, formatMissingSessionCwdPrompt(issue), [
		{ label: "Continue", value: issue.fallbackCwd },
		{ label: "Cancel", value: undefined },
	]);
}

export interface MainOptions {
	extensionFactories?: InlineExtension[];
	/**
	 * Called once the first-token answers (help, version) are behind and the invocation is about to reach main()'s
	 * action branches. A caller that drives main() in process observes that point here; the binary passes nothing.
	 */
	beforeActions?: () => void;
}

/**
 * Supply grok-night as a non-persistent fallback until a user explicitly chooses
 * a theme. Existing settings are always returned first.
 */
export function applyGrokNeoThemeFallback(settingsManager: SettingsManager): void {
	if (settingsManager.getThemeSetting() !== undefined) return;

	const getThemeSetting = settingsManager.getThemeSetting.bind(settingsManager);
	const setTheme = settingsManager.setTheme.bind(settingsManager);
	let fallbackActive = true;

	settingsManager.getThemeSetting = () => getThemeSetting() ?? (fallbackActive ? "grok-night" : undefined);
	settingsManager.setTheme = (theme) => {
		fallbackActive = false;
		setTheme(theme);
	};
}

export interface CliRuntimeConfiguration {
	parsed: Args;
	cwd: string;
	agentDir: string;
	appMode: AppMode;
	/** Resolved `--tool-runtime` (flag, then env); absent means `in-process`. A worker isolate never re-reads env. */
	toolRuntime?: ToolRuntimeKind;
}

/** Fixed launch data is cloneable; UI callbacks and extension factories stay in their isolate. */
export function createCliRuntimeFactory(
	configuration: CliRuntimeConfiguration,
	local: {
		extensionFactories?: InlineExtension[];
		startupSettingsManager?: SettingsManager;
		startupLoadingIndicator?: ReturnType<typeof createStartupLoadingIndicator>;
		/**
		 * One model runtime for every session this factory creates. A shared host's
		 * sessions all live in one agent dir, so they would each build an identical
		 * runtime - ~100 ms of loop CPU per open that, concurrent, every open pays
		 * N times over (senpi#1844). Provider registration is keyed by id and
		 * merges, so replaying each session's extension providers into one runtime
		 * is idempotent.
		 */
		modelRuntime?: ModelRuntime;
	} = {},
): PreparableRuntimeFactory {
	const { parsed, cwd, agentDir, appMode, toolRuntime } = configuration;
	const extensionFactories = local.extensionFactories ?? builtInExtensions;
	const startupSettingsManager =
		local.startupSettingsManager ??
		SettingsManager.create(cwd, agentDir, {
			projectTrusted: startupProjectTrusted(parsed.projectTrustOverride, cwd, agentDir),
		});
	const startupLoadingIndicator =
		local.startupLoadingIndicator ??
		createStartupLoadingIndicator({
			writer: () => {},
			isTTY: false,
			label: `Loading ${APP_NAME}`,
		});
	const trustStore = new ProjectTrustStore(agentDir);
	// An answer this process gave a folder without saving it, with the trust store revision it was given under. It
	// lives until the store is next written, by anyone, for any folder (#6823 review M1).
	const projectTrustByCwd = new Map<
		string,
		{ readonly savedState: null | "no_inherit"; readonly revision: string; readonly trusted: boolean }
	>();
	const trustPromptMode: AppMode =
		parsed.help || parsed.listModels !== undefined || parsed.listTips ? "print" : appMode;
	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const resolvedThemePaths = resolveCliPaths(cwd, parsed.themes);
	// The cwd-bound services one session needs, built alone: the runtime factory below builds them
	// before its session, and a multi-session host's `warm` builds and drops them (senpi#2314).
	const createServices = async ({
		cwd,
		agentDir,
		projectTrustContext,
		launchProfile,
		mcpRegistry,
		isInitialRuntime,
	}: Omit<Parameters<CreateAgentSessionRuntimeFactory>[0], "sessionManager" | "sessionStartEvent"> & {
		isInitialRuntime: boolean;
	}) => {
		const timer = startOpenTimer("runtime-services");
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const hasTrustRequiringResources = hasTrustRequiringProjectResources(cwd, agentDir);
		// The saved decision, including the one a linked git worktree inherits from its main checkout (senpi#4388).
		const savedState = await getSavedProjectTrustState(trustStore, cwd);
		const savedProjectTrust = savedState === "no_inherit" ? null : savedState;
		// The memo stands in for an unsaved answer only while it still answers what is saved. Given with nothing saved,
		// it holds while nothing is saved for the folder (#6823 review L2); given under a `no_inherit` entry, only
		// while the trust store is unchanged since, so no save in between, even one that restores the entry, can
		// bring it back (#6823 review H1, M1), while with no save in between it holds for this process's later
		// sessions of the folder (#6823 review L1). A saved decision always wins.
		const trustRevision = await trustStore.revision();
		const remembered = projectTrustByCwd.get(cwd);
		const cachedProjectTrust =
			remembered !== undefined &&
			remembered.savedState === savedState &&
			(savedState === null || remembered.revision === trustRevision)
				? remembered.trusted
				: undefined;
		timer.mark("project_trust");
		// A full-access session trusts its project without asking, for that session only: nothing is
		// cached here or saved to the trust store, and a saved "do not trust" still wins (#2465).
		const fullAccessTrust =
			presetTrustsProject(
				sessionExtensionFlagValues(parsed.unknownFlags, launchProfile).get("permission-preset"),
				(startupSettingsManager.getGlobalSettings() as { readonly permissionPreset?: unknown }).permissionPreset,
			) && savedProjectTrust !== false;
		const shouldResolveProjectTrust =
			parsed.projectTrustOverride === undefined &&
			cachedProjectTrust === undefined &&
			!fullAccessTrust &&
			hasTrustRequiringResources;
		// Only a decision trusts a project; a folder with nothing gated is "vacuous": nothing is asked and nothing
		// project-scoped is read, and a saved "do not trust" always wins.
		const projectTrusted = shouldResolveProjectTrust
			? false
			: (cachedProjectTrust ?? parsed.projectTrustOverride ?? (fullAccessTrust || savedProjectTrust === true));
		// Nothing gated at open, so nothing was asked and nothing project-scoped is read: gated content that appears later
		// asks for a decision at the next load.
		const trustIsVacuous =
			projectTrustBasisOf({
				trusted: projectTrusted,
				nothingGated: !hasTrustRequiringResources,
				savedProjectTrust,
				explicit: parsed.projectTrustOverride !== undefined || cachedProjectTrust !== undefined,
			}) === "vacuous";
		// Trusted only because of Full access (nothing else granted it): leaving Full access withdraws it (#3420 T5).
		const trustFromFullAccess =
			fullAccessTrust &&
			cachedProjectTrust === undefined &&
			parsed.projectTrustOverride === undefined &&
			savedProjectTrust !== true;
		const runtimeSettingsManager = SettingsManager.create(cwd, agentDir, {
			projectTrusted,
			projectTrustVacuous: trustIsVacuous,
			trustFromFullAccess,
			projectTrustLocked: parsed.projectTrustOverride !== undefined,
			projectTrustBasis: savedProjectTrust,
		});
		// The opener's per-session fallback policy is an in-memory override: never saved, never shared.
		if (launchProfile?.retryFallback) applyRetryFallbackProfile(runtimeSettingsManager, launchProfile.retryFallback);
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: runtimeSettingsManager,
			...(local.modelRuntime === undefined ? {} : { modelRuntime: local.modelRuntime }),
			mcpRegistry,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: sessionExtensionFlagValues(parsed.unknownFlags, launchProfile),
			resourceLoaderReloadOptions: shouldResolveProjectTrust
				? {
						resolveProjectTrust: async ({ extensionsResult }) => {
							const trusted = await resolveProjectTrusted({
								cwd,
								agentDir,
								trustStore,
								trustOverride: parsed.projectTrustOverride,
								defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
								extensionsResult,
								projectTrustContext:
									projectTrustContext ??
									pauseIndicatorDuringPrompts(
										createProjectTrustContext({
											cwd,
											mode: isInitialRuntime ? trustPromptMode : appMode,
											settingsManager: startupSettingsManager,
											hasUI: isInitialRuntime && trustPromptMode === "interactive",
										}),
										startupLoadingIndicator,
									),
								onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
							});
							if (savedState === null || savedState === "no_inherit")
								projectTrustByCwd.set(cwd, { savedState, revision: trustRevision, trusted });
							return trusted;
						},
					}
				: trustIsVacuous
					? {
							// Asks through the opener's trust UI (desktop, RPC). The terminal's startup prompt cannot draw over a
							// running TUI, so without one this stays untrusted and interactive mode asks with its /trust selector.
							resolveLapsedProjectTrust: ({ extensionsResult }) =>
								resolveProjectTrusted({
									cwd,
									agentDir,
									trustStore,
									defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
									extensionsResult,
									projectTrustContext:
										projectTrustContext ??
										createProjectTrustContext({
											cwd,
											mode: appMode,
											settingsManager: startupSettingsManager,
											hasUI: false,
										}),
									onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
								}),
						}
					: undefined,
			resourceLoaderOptions: {
				// Per-session identity reaches the extensions this session loads and stops
				// there: it is deliberately NOT merged into `parsed`, so it can never move
				// a model, an auth decision or a CLI flag.
				sessionKind: launchProfile?.sessionKind,
				sessionContext: launchProfile?.sessionContext,
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				additionalThemePaths: resolvedThemePaths,
				noExtensions: parsed.noExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				appendSystemPromptText: launchProfile?.persona?.appendSystemPrompt,
				extensionFactories,
				// Last: a session's grants (persona.grants, senpi#7944) withhold context files, skills and prompt
				// templates whatever the host's own flags say.
				...grantedResourceLoaderOptions(launchProfile?.persona?.grants),
			},
		});
		timer.mark("services");
		return { services, projectTrustDiagnostics };
	};
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
		launchProfile: requestedProfile,
		mcpRegistry,
	}) => {
		// The persona the session file records, or the opener's recorded now: never less than the file holds (senpi#7979).
		const persona = await durableSessionPersona(sessionManager, requestedProfile?.persona, cwd);
		const launchProfile =
			persona === requestedProfile?.persona
				? requestedProfile
				: Object.freeze({ ...(requestedProfile ?? { cwd }), persona });
		const isInitialRuntime = sessionStartEvent === undefined;
		const markSwitch = (label: string): void => {
			if (sessionStartEvent?.reason === "resume") time(label, "switch");
		};
		const { services, projectTrustDiagnostics } = await createServices({
			cwd,
			agentDir,
			...(projectTrustContext !== undefined ? { projectTrustContext } : {}),
			...(launchProfile !== undefined ? { launchProfile } : {}),
			...(mcpRegistry !== undefined ? { mcpRegistry } : {}),
			isInitialRuntime,
		});
		markSwitch("services");
		const { settingsManager, modelRuntime, resourceLoader } = services;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...projectTrustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnosticsWithContext(settingsManager, "runtime creation"),
			...collectExtensionLoadDiagnostics(resourceLoader.getExtensions().errors),
			...(resourceLoader.getExtensions().warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `Extension package "${path}": ${warning}`,
			})),
		];

		const modelPatterns = getModelNarrowingPatterns({
			cliPatterns: parsed.models,
			legacyEnabledPatterns: settingsManager.getEnabledModels(),
		});
		const scopedModels =
			modelPatterns && modelPatterns.length > 0
				? await resolveModelScope(modelPatterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
				: [];
		// Multi-session opens carry their per-session startup choices here rather
		// than through process argv. This deliberately feeds the same resolver as
		// --provider/--model/--thinking, preserving classic flag semantics.
		if (
			personaToolsUnsupported(launchProfile?.persona, {
				...parsed,
				defaultTools: settingsManager.getDefaultTools(),
			})
		)
			throw new Error(
				"persona_tools_unsupported: this host restricts its built-in tools by default (--no-builtin-tools or settings defaultTools) without --tools, so open_session.persona.tools cannot be applied without risking a wider tool set",
			);
		const runtimeParsed: Args =
			launchProfile === undefined
				? parsed
				: {
						...withSessionPersona(parsed, launchProfile.persona),
						...(launchProfile.creationModel === undefined
							? {}
							: {
									provider: launchProfile.creationModel.provider,
									model: launchProfile.creationModel.modelId,
								}),
						...(launchProfile.initialThinkingLevel === undefined
							? {}
							: { thinking: launchProfile.initialThinkingLevel as Args["thinking"] }),
					};
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(
			runtimeParsed,
			scopedModels,
			sessionManager.hasContextMessages(),
			modelRuntime,
			settingsManager,
		);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		if (isInitialRuntime) {
			startupLoadingIndicator.setPhase("opening session");
		}
		markSwitch("sessionOptions");
		// A labelled open fails here, before any session exists, when its refusal cannot be made durable. A runtime that
		// replaces the session (new, switch, fork, clone) is built without the label (`replacementLaunchProfile`).
		if (refusesApprovals(launchProfile?.sessionContext)) await recordOpenerRefusal(sessionManager);
		const timer = startOpenTimer("runtime-session");
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: sessionOptions.model,
			initialModelProvenance: sessionOptions.initialModelProvenance,
			thinkingLevel: sessionOptions.thinkingLevel,
			thinkingSelection: sessionOptions.thinkingSelection,
			serviceTier: sessionOptions.serviceTier,
			scopedModels: sessionOptions.scopedModels,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
			customTools: sessionOptions.customTools,
			autoTitleSessions: resolveAutoTitleSessions(
				appMode,
				parsed,
				sessionManager.hasContextMessages(),
				parseClientCapabilities(envValue("RPC_CLIENT_CAPABILITIES")),
				launchProfile?.autoTitle,
			),
			promptSurface: launchProfile?.promptSurface,
			browserEngine: launchProfile?.browserEngine,
			sessionEnv: launchProfile?.sessionEnv,
			...(launchProfile?.persona?.grants !== undefined ? { grants: launchProfile.persona.grants } : {}),
			...(toolRuntime !== undefined ? { toolRuntime } : {}),
		});
		markSwitch("createSession");
		timer.mark("create_session");
		const cliThinkingOverride = runtimeParsed.thinking !== undefined || cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			// senpi#2395: re-apply the level the CLI asked for, so a clamp keeps its requested level and reason.
			const selection = created.session.thinkingSelection as ClampedThinkingSelection | undefined;
			created.session.setThinkingLevel(selection?.requested ?? created.session.thinkingLevel);
		}

		return {
			...created,
			services,
			diagnostics,
			...(persona !== undefined ? { persona } : {}),
		};
	};
	// A host open creates its session with no start event, so a warm prepares exactly that open.
	return completeCompactFactory(createRuntime, async (options) => {
		await createServices({ ...options, isInitialRuntime: true });
	});
}

/** Prints the help screen from the flags alone and exits 0; never loads the model runtime or a session. */
async function answerHelp(
	parsed: Args,
	cwd: string,
	agentDir: string,
	extensionFactories: InlineExtension[],
): Promise<never> {
	// Help is answered before main()'s agent-dir guard, and the compiled binary reaches it without cli.ts's: its
	// resource loading writes cache/ and extensions/ under the agent dir, whose nested `mkdir -p` would otherwise
	// create it with the umask's group bits, which the RPC host refuses as its key root (senpi#6560).
	ensureAgentDir(agentDir);
	const projectTrusted = resolveHelpProjectTrust(parsed, cwd, agentDir);
	const scope = helpFlagsScope(parsed, cwd, agentDir, projectTrusted);
	const { flags, extensionPaths } = await resolveHelpExtensionFlags({
		cwd,
		agentDir,
		settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
		additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions) ?? [],
		noExtensions: parsed.noExtensions === true,
		extensionFactories,
	});
	writeHelpFlagsCache({ scope, flags, extensionPaths });
	return printThenExit(() => {
		printHelp(flags);
		printTimings();
	}, 0);
}

export async function main(args: string[], options?: MainOptions) {
	// First statement: seals the slot before any extension or resource path can load code (D11, senpi#4249).
	const presenterAccountAuthority = takePresenterAccountAuthority();
	// Before anything can start a child that would inherit the OSC 7577 token (senpi#7493).
	const programResumeToken = await takeProgramResumeToken();
	resetTimings();
	// The pre-main phase - runtime boot, cli.js, and this module's static import graph - is already
	// over when the first statement runs, so it is read from the process clock rather than measured.
	recordTiming("processStart->main", Math.round(process.uptime() * 1000));
	// A stdio RPC client sees nothing until startup ends, so a stall names its last phase on stderr (senpi#7556).
	const rpcStartupStall = isStdioRpcLaunch(args)
		? armStartupStallNotice({
				deadlineMs: RPC_STARTUP_STALL_DEADLINE_MS,
				label: `${APP_NAME} rpc`,
				lastPhase: lastTimedPhase,
				write: (line) => void process.stderr.write(line),
			})
		: undefined;
	const extensionFactories = [...builtInExtensions, ...(options?.extensionFactories ?? [])];
	// Help or version as the first token is answered here, before any branch can start or run anything: the classifier
	// calls these invocations exempt by the same predicate, so they never read the private table (B10).
	const metaRequest = firstTokenMetaRequest(args);
	if (metaRequest === "version") {
		await printThenExit(() => console.log(DISPLAY_VERSION), 0);
		return;
	}
	if (metaRequest === "help") {
		await answerHelp(parseArgs(args), process.cwd(), getAgentDir(), extensionFactories);
		return;
	}
	options?.beforeActions?.();
	const offlineMode =
		args.includes("--print-prompt-sizes") || args.includes("--offline") || isTruthyEnvFlag(envValue("OFFLINE"));
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}

	// Internal launch surface used by bundled/rebranded runtimes. It is deliberately
	// not accepted by parseArgs, so existing CLI modes remain unchanged. The route and
	// the RPC host graph behind it live in ./modes/rpc/supervisor-route.ts.
	if (await dispatchInternalSupervisor(args)) {
		return;
	}

	// Before any command writes under it: a nested `mkdir -p` would otherwise create the agent dir with the
	// umask's group bits, and the RPC host refuses that dir as its key root (senpi#6560).
	const agentDir = getAgentDir();
	ensureAgentDir(agentDir);

	if (await runAuthCommand(args)) {
		return;
	}

	if (isModelsDiscoverCommand(args)) {
		process.exitCode = await runModelsDiscoverCommand(args.slice(2));
		return;
	}

	if (process.platform === "win32") {
		cleanupWindowsSelfUpdateQuarantine(getInstallPackageDir());
	}

	const cwd = process.cwd();
	const fromSourceWarning = getFromSourceRealConfigWarning(agentDir);
	if (fromSourceWarning) {
		console.error(chalk.yellow(fromSourceWarning));
	}
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher();

	if (await dispatchPackageCommand(args, { extensionFactories })) {
		const exitCode = process.exitCode ?? 0;
		if (process.platform === "win32" && exitCode === 0 && args[0] === "update") {
			// We normally prefer process.exit(0) for package commands so bad extensions cannot keep
			// one-shot commands alive. On Windows, Node can assert after fetch() if process.exit(0)
			// runs during teardown; let successful `pi update` drain naturally instead.
			// https://github.com/nodejs/node/issues/56645
			return;
		}
		await exitAfterOutput("", exitCode);
		return;
	}

	if (await dispatchConfigCommand(args, { extensionFactories })) {
		return;
	}

	// The shared-daemon command: one JSON line on stdout and an exit code that classifies it, so it
	// exits here rather than falling through into argument parsing and the interactive path.
	const hostExitCode = await dispatchHostCommand(args);
	if (hostExitCode !== undefined) {
		await exitAfterOutput("", hostExitCode);
		return;
	}

	// Durable scheduled prompts: fired out of process, so a job scheduled by an exited --print run still runs.
	const scheduleExitCode = await dispatchScheduleCommand(args);
	if (scheduleExitCode !== undefined) {
		await exitAfterOutput("", scheduleExitCode);
		return;
	}

	// `senpi mcp add|remove|list|login|logout` works without a session; loaded on demand like the deferred commands.
	if (args[0] === "mcp") {
		const { runMcpCliProcess } = await import("./core/extensions/builtin/mcp/cli.ts");
		await exitAfterOutput("", await runMcpCliProcess(args.slice(1), cwd, agentDir));
		return;
	}

	const parsed = parseArgs(args);
	setLaunchProjectTrustOverride(parsed.projectTrustOverride);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	// An invocation that starts no session never reads the private table (security design B10).
	const launchKey =
		classifyInvocation(args) === "no_session"
			? undefined
			: await readLaunchKey().catch((error: unknown) =>
					error instanceof LaunchKeyError
						? error
						: new LaunchKeyError("launch_key_unreadable", "the launch key could not be read"),
				);
	if (launchKey instanceof LaunchKeyError) {
		console.error(chalk.red(`Error: ${launchKey.code}: ${launchKey.message}`));
		process.exit(LAUNCH_KEY_FAILED_EXIT_CODE);
	}
	if (launchKey !== undefined && parsed.apiKey !== undefined) {
		console.error(chalk.red("Error: --api-key and a launch key cannot be combined"));
		process.exit(1);
	}
	if (launchKey !== undefined) parsed.apiKey = launchKey;
	const toolRuntimeResolution = resolveToolRuntime(parsed);
	// --version and --help never run a tool, so a bad tool-runtime env value must not block them.
	if (!toolRuntimeResolution.ok && !parsed.version && !parsed.help) {
		console.error(chalk.red(`Error: ${toolRuntimeResolution.message}`));
		process.exit(1);
	}
	const toolRuntime = toolRuntimeResolution.ok ? toolRuntimeResolution.value : "in-process";
	time("parseArgs");

	if (parsed.version) {
		await printThenExit(() => console.log(DISPLAY_VERSION), 0);
		return;
	}

	if (parsed.attach && parsed.session && !parsed.help) {
		const { runAttachedTui } = await import("./modes/interactive/run-attached-tui.ts");
		try {
			await runAttachedTui({
				address: parsed.attach,
				session: parsed.session,
				tuiMode: parsed.tuiMode,
				theme: parsed.useTheme,
			});
		} catch (error) {
			// A refusal or connection failure is the user's next step, not a crash: one line, no stack.
			await printThenExit(
				() => console.error(`Error: ${error instanceof Error ? error.message : String(error)}`),
				1,
			);
		}
		return;
	}

	if (parsed.export) {
		const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
		const exported = await exportSessionHtml({ session: parsed.export, ...(outputPath ? { out: outputPath } : {}) });
		if (exported.kind === "error") {
			console.error(chalk.red(`Error: ${exported.error.message}`));
			return process.exit(1);
		}
		await printThenExit(() => console.log(`Exported to: ${exported.value.path}`), 0);
		return;
	}

	let appMode: AppMode = parsed.printPromptSizes
		? "print"
		: resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const shouldTakeOverStdout =
		appMode !== "interactive" && (!isPlainRuntimeMetadataCommand(parsed) || (parsed.help && parsed.mode === "json"));
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}
	let restoreConsoleLog: (() => void) | undefined;
	if (parsed.mode === "json") {
		const log = console.log;
		console.log = (...args: unknown[]) => console.error(...args);
		restoreConsoleLog = () => {
			console.log = log;
		};
		process.once("exit", restoreConsoleLog);
	}
	// A command that returns before print mode hands stdout back as print mode does, for a caller whose
	// process.exit returns (an embedder or a test).
	const releaseOutput = (): void => {
		restoreStdout();
		if (restoreConsoleLog) {
			process.off("exit", restoreConsoleLog);
			restoreConsoleLog();
		}
	};

	const sessionRefusal = sessionFlagRefusal(parsed);
	if (sessionRefusal !== undefined) {
		console.error(chalk.red(`Error: ${sessionRefusal}`));
		process.exit(1);
	}

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(cwd);
	time("runMigrations");

	const startupSettingsManager = SettingsManager.create(cwd, agentDir, {
		projectTrusted: startupProjectTrusted(parsed.projectTrustOverride, cwd, agentDir),
	});
	reportDiagnostics(collectSettingsDiagnosticsWithContext(startupSettingsManager, "startup session lookup"));

	// Help is answered from the flags alone, so it stops here instead of continuing into the model
	// runtime, the session manager and the rest of the resource load. The flags are cached for the
	// next run, which `cli.ts` then answers before this module is even imported.
	if (isPlainHelpRequest(parsed)) {
		await answerHelp(parsed, cwd, agentDir, extensionFactories);
		return;
	}

	if (parsed.listTips) {
		const { listTips } = await import("./cli/list-tips.ts");
		await printThenExit(listTips, 0);
		releaseOutput();
		return;
	}

	if (parsed.listModels !== undefined) {
		const services = await createModelListingServices(parsed, {
			cwd,
			agentDir,
			settingsManager: startupSettingsManager,
			extensionFactories,
		});
		reportDiagnostics([
			...services.diagnostics,
			...collectSettingsDiagnosticsWithContext(services.settingsManager, "model listing"),
			...(await collectAuthDiagnostics(services.authStorage, "model listing", { persistSeen: true })),
		]);
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await printThenExit(() => listModels(services.modelRegistry, searchPattern), 0);
		releaseOutput();
		return;
	}

	// Experimental first-time setup: theme choice and analytics opt-in.
	// Runs before any runtime services are created so the chosen settings apply everywhere.
	if (
		appMode === "interactive" &&
		!parsed.help &&
		parsed.listModels === undefined &&
		!parsed.listTips &&
		shouldRunFirstTimeSetup()
	) {
		await showFirstTimeSetup(startupSettingsManager);
		time("firstTimeSetup");
	}

	if (appMode === "interactive" && parsed.useTheme !== undefined) {
		startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
	}

	// Installs nothing unless SENPI_MEMORY_REPORT=1; then SIGUSR2 writes a memory report for every live session.
	installMemoryReportSignal();

	if (parsed.hand) {
		const { runHand } = await import("./modes/hand/hand-entry.ts");
		initTheme(startupSettingsManager.getTheme(), false);
		printTimings();
		await runHand({
			configuration: { parsed, cwd, agentDir, appMode, toolRuntime },
			...(options?.extensionFactories ? { extensionFactories: options.extensionFactories } : {}),
		});
	}

	if (appMode === "rpc" && parsed.multiSession) {
		if (options?.extensionFactories?.length)
			throw new Error("Shared RPC workers require file-backed extensions; inline factories cannot cross isolates");
		const { presenterBootstrapFd, mcpPresenterEnforcement, ...sessionArgs } = parsed;
		const runtimeConfiguration = { parsed: sessionArgs, cwd, agentDir, appMode, toolRuntime };
		// Socket hosts (the machine-wide daemon) run every session IN this process:
		// createHostCore selects the worker registry only when a workerConfiguration
		// is passed, so withholding it is what selects the uncapped in-process registry.
		const sessionRuntime = resolveSessionRuntime(parsed);
		const { runMultiSessionHost } = await import("./modes/rpc/multi-session-host.ts");
		const { headlessHostOptions } = await import("./modes/headless/headless-host.ts");
		// In-process sessions share the host's model runtime: one agent dir, one
		// catalog. Worker sessions build their own inside the isolate - an object
		// cannot cross that boundary - so the shared one is offered only here.
		const hostModelRuntime =
			sessionRuntime === "worker"
				? undefined
				: await ModelRuntime.create({
						credentials: AuthStorage.create(join(agentDir, "auth.json")),
						authPath: join(agentDir, "auth.json"),
						agentDir,
						modelsPath: join(agentDir, "models.json"),
						signal: AbortSignal.timeout(15_000),
					});
		void hostModelRuntime?.startBackgroundCatalogRefresh();
		// The multi-session host below never returns, so the initTheme() call further
		// down main() is unreachable on this path. Extensions load per open_session and
		// read the theme proxy: the worker runtime initializes the theme inside each
		// session worker, but the in-process runtime (the socket-host default) shares
		// this process, so the host must initialize the theme before serving sessions -
		// otherwise theme-touching extensions fail with "Theme not initialized. Call
		// initTheme() first." (senpi#1894).
		initTheme(startupSettingsManager.getTheme(), false);
		if (!offlineMode) {
			startSubscriptionUsagePolling({ agentDir, report: (message) => void process.stderr.write(`${message}\n`) });
		}
		printTimings();
		const hostOptions = {
			presenterBootstrapFd,
			mcpPresenterEnforcement,
			...(presenterAccountAuthority === undefined ? {} : { presenterAccountAuthority }),
			agentDir,
			createRuntime: createCliRuntimeFactory(runtimeConfiguration, {
				...(hostModelRuntime === undefined ? {} : { modelRuntime: hostModelRuntime }),
			}),
			...(sessionRuntime === "worker" ? { workerConfiguration: runtimeConfiguration } : {}),
			cwd,
			creationModel:
				parsed.provider && parsed.model ? { provider: parsed.provider, modelId: parsed.model } : undefined,
			initialThinkingLevel: parsed.thinking,
			listen: parsed.listen,
			toolRuntime,
		};
		await runMultiSessionHost(parsed.headless ? headlessHostOptions(hostOptions) : hostOptions);
	}

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager, appMode);
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const selectedCwd = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (!selectedCwd) {
				process.exit(0);
			}
			sessionManager = SessionManager.open(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd);
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	// Immediate feedback while the heavy runtime (extensions, models, trust) is
	// created; without it the terminal stays blank and looks stuck (codex-style
	// UI-first startup). Stopped before any other surface writes to stdout.
	const startupLoadingIndicator = createStartupLoadingIndicator({
		writer: (chunk) => process.stdout.write(chunk),
		isTTY: process.stdout.isTTY === true,
		label: `Loading ${APP_NAME}`,
	});
	if (
		shouldShowStartupLoadingIndicator({
			appMode,
			stdoutIsTTY: process.stdout.isTTY === true,
			helpRequested: parsed.help === true,
		})
	) {
		startupLoadingIndicator.start();
		startupLoadingIndicator.setPhase("extensions & models");
	}

	const createRuntime = createCliRuntimeFactory(
		{ parsed, cwd, agentDir, appMode, toolRuntime },
		{ extensionFactories, startupSettingsManager, startupLoadingIndicator },
	);
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	})
		.catch((error: unknown) => {
			// A model that cannot start is the user's to fix, not a crash: one line and its fix (senpi#3333).
			if (!(error instanceof ModelUsabilityBudgetError)) throw error;
			// Stop the spinner first: exit runs before `.finally`, and its line has no newline.
			startupLoadingIndicator.stop();
			console.error(chalk.red(error.message));
			process.exit(1);
		})
		.finally(() => {
			startupLoadingIndicator.stop();
		});
	time("createAgentSessionRuntime");
	if (parsed.printPromptSizes) {
		await printPromptSizes(runtime);
	}
	await prepareSessionOpening(sessionManager, appMode);
	const { services, session, modelFallbackMessage } = runtime;
	const { settingsManager, modelRuntime, resourceLoader } = services;
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());

	const loadedExtensions = resourceLoader.getExtensions().extensions;
	const extensionFlags = loadedExtensions.flatMap((extension) => Array.from(extension.flags.values()));
	// Before extensions load, a bare option can consume the next positional as a string value.
	const booleanExtensionFlags = new Set<string>();
	for (const name of parsed.unknownFlags.keys()) {
		// applyExtensionFlagValues uses the first declaration when extensions share a name.
		if (extensionFlags.find((flag) => flag.name === name)?.type === "boolean") {
			booleanExtensionFlags.add(name);
			parsed.unknownFlags.set(name, true);
		}
	}
	if (booleanExtensionFlags.size > 0) {
		parsed.messages = parseArgs(args, { booleanExtensionFlags }).messages;
	}
	if (parsed.help) {
		await printThenExit(() => printHelp(extensionFlags), 0);
		await runtime.dispose();
		releaseOutput();
		return;
	}
	time("extensionFlags");
	// Every full launch refreshes what `--help` reads, so the fast path stays warm without a help
	// run of its own.
	writeHelpFlagsCache({
		scope: helpFlagsScope(parsed, cwd, agentDir, settingsManager.isProjectTrusted()),
		flags: extensionFlags,
		extensionPaths: loadedExtensions.map((extension) => extension.resolvedPath),
	});
	time("helpFlagsCache");

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedStdin(pipedStdinOptions(parsed, process.stderr));
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");
	// An RPC process always has a parent that watches its exit; every other mode dies unobserved.
	recordProcessLifetime(agentDir, appMode, { supervised: appMode === "rpc" });
	time("recordProcessLifetime");

	const { initialMessage, initialImages, initialTitlePrompt } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	if (parsed.grokNeo && appMode === "interactive") {
		applyGrokNeoThemeFallback(settingsManager);
	}
	initTheme(settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	reportDiagnostics(runtime.diagnostics);
	// senpi#2395: print/json/RPC runs report a startup thinking clamp on stderr; the TUI shows its own warning.
	const startupThinkingClamp = runtime.session.startupThinkingClamp;
	if (appMode !== "interactive" && startupThinkingClamp) {
		reportDiagnostics([{ type: "warning", message: formatThinkingClampWarning(startupThinkingClamp) }]);
	}
	if (appMode !== "interactive") {
		reportDiagnostics(
			[...(resourceLoader.getAgentsFiles().diagnostics ?? []), ...resourceLoader.getSkills().diagnostics]
				.filter(
					(diagnostic) =>
						diagnostic.type === "warning" &&
						(diagnostic.category === "size-limit" || diagnostic.category === "skill-untrusted"),
				)
				.map((diagnostic) => ({
					type: "warning" as const,
					message: diagnostic.path ? `${diagnostic.path}: ${diagnostic.message}` : diagnostic.message,
				})),
		);
		reportDiagnostics(
			await collectAuthDiagnostics(services.authStorage, "runtime creation", { persistSeen: appMode !== "rpc" }),
		);
	}
	if (runtime.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
		if (runtime.diagnostics.some((diagnostic) => diagnostic.message.includes("Failed to load extension"))) {
			console.error(chalk.yellow(EXTENSION_LOAD_FAILURE_HINT));
		}
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	if (appMode !== "interactive" && appMode !== "rpc" && !initialMessage && parsed.messages.length === 0) {
		console.error(chalk.red(`Error: Print mode requires a prompt. Use "${APP_NAME} --help" for usage.`));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(envValue("STARTUP_BENCHMARK"));
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && appMode === "rpc") {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void modelRuntime
			.refresh({ signal: controller.signal })
			.catch(() => {})
			.finally(() => clearTimeout(timeout));
	}

	// Every mode hosts the eval kernel, and a worker thread that is terminated takes its children's exit
	// watchers with it, so single-session modes arm the same reaper the multi-session host runs (#1962). The
	// TUI owns stderr, so interactive mode reaps silently.
	const stopChildReaper = await startHostChildReaper(
		appMode === "interactive" ? () => {} : (message) => void process.stderr.write(`${message}\n`),
	);

	// Subscription limits are known before the first turn (senpi#3684); one-shot print runs never poll.
	if (!offlineMode && (appMode === "rpc" || appMode === "interactive")) {
		startSubscriptionUsagePolling({
			agentDir,
			// The TUI owns stderr in interactive mode, as with the child reaper below.
			report: appMode === "interactive" ? () => {} : (message) => void process.stderr.write(`${message}\n`),
		});
	}

	if (appMode === "rpc") {
		const { runRpcMode } = await import("./modes/rpc/rpc-mode.ts");
		printTimings();
		rpcStartupStall?.ready();
		await runRpcMode(runtime, toolRuntime);
	} else if (appMode === "interactive") {
		// Keep the TUI graph out of headless RPC children. This is intentionally at the
		// mode seam: interactive startup still loads the same module before first use.
		const { InteractiveMode } = await import("./modes/interactive/interactive-mode.ts");
		const interactiveMode = new InteractiveMode(runtime, {
			mcpPresenterEnforcement: parsed.mcpPresenterEnforcement,
			migratedProviders,
			authNotices: await interactiveAuthNotices(services.authStorage),
			legacyPiEditNotice: legacyPiEditStartupNotice(),
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialTitlePrompt,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			chrome: parsed.grokNeo ? "grok" : undefined,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			programResumeToken,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			interactiveMode.stop();
			stopThemeWatcher();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			// Benchmark runs leave the TUI's terminal handles active, so returning here only parks the
			// loop; the measurement is complete, so the process ends with it.
			process.exit(0);
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		reportDiagnostics(await collectAuthDiagnostics(services.authStorage, "print mode", { persistSeen: true }));
		stopChildReaper();
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
