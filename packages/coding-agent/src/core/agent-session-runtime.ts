import { openingCallersVerdict, type TelemetryCallersVerdict, type TelemetryConsent } from "./telemetry-consent.ts";
import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join, parse, resolve } from "node:path";
import { resolvePath } from "../utils/paths.ts";
import type { AgentSession } from "./agent-session.ts";
import type { AgentSessionRuntimeDiagnostic, AgentSessionServices } from "./agent-session-services.ts";
import type { BrowserEngine } from "./browser-engine.ts";
import type { PromptSurface } from "./dynamic-prompt/types.ts";
import type { HostMcpRegistry } from "./extensions/builtin/mcp/host-registry.ts";
import type {
	ProjectTrustContext,
	ReplacedSessionContext,
	SessionContext,
	SessionKind,
	SessionShutdownEvent,
	SessionStartEvent,
} from "./extensions/index.ts";
import { type ExtensionRunner, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { recordOpenerRefusal, refusesApprovals, replacementLaunchProfile } from "./opener-approvals.ts";
import {
	applyClientPermissionMode,
	clientNamedPreset,
	markHostDefaultPresetFlag,
	withClientPreset,
} from "./permission-mode.ts";
import type { CreateAgentSessionResult } from "./sdk.ts";
import { assertSessionCwdExists } from "./session-cwd.ts";
import type { SessionHolderEndpoint } from "./session-hold-errors.ts";
import { holdSessionFile, type SessionHold } from "./session-holders.ts";
import { SessionManager } from "./session-manager.ts";
import type { SessionPersona } from "./session-persona.ts";
import { assertSessionPersistable, type SessionPersistence } from "./session-persistence.ts";
import { reserveSessionWrite, unregisterSessionWriter } from "./session-write-reservation.ts";
import type { SettingsManager } from "./settings-manager.ts";
import { resetTimings, time } from "./timings.ts";
import { getSavedProjectTrust, ProjectTrustStore } from "./trust-manager.ts";
import { listTrustGatedProjectContentAsync } from "./trust-gated-content.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";

/**
 * Result returned by runtime creation.
 *
 * The caller gets the created session, its cwd-bound services, and all
 * diagnostics collected during setup.
 */
export interface CreateAgentSessionRuntimeResult extends CreateAgentSessionResult {
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
	/** The persona the session runs under when its file records one or its opener named one (senpi#7979). */
	persona?: SessionPersona;
}

/** The profile with the persona the factory found the session running under; the file's record wins (senpi#7979). */
function withRuntimePersona(
	profile: Readonly<AgentSessionLaunchProfile> | undefined,
	persona: SessionPersona | undefined,
	cwd: string,
): Readonly<AgentSessionLaunchProfile> | undefined {
	if (persona === undefined || persona === profile?.persona) return profile;
	return Object.freeze({ ...(profile ?? { cwd }), persona });
}

/** Immutable flags selected when a runtime is first launched. */
export interface AgentSessionLaunchProfile {
	cwd: string;
	spawnedBy?: import("./session-lifecycle-types.ts").SpawnedBy;
	/** Host-owned public endpoint evidence; never sourced from client session context. */
	holderEndpoint?: SessionHolderEndpoint;
	permissionPreset?: string;
	/** `host_default`: `permissionPreset` is the host's own default (an embedder's host option), not a client's choice. */
	permissionPresetSource?: "host_default";
	creationModel?: { provider: string; modelId: string };
	initialThinkingLevel?: string;
	/**
	 * Visibility class of this session (`open_session.kind`), absent for classic
	 * launches. It reaches the extensions this session loads and nothing else: it
	 * never takes part in auth, model or resource resolution.
	 */
	sessionKind?: SessionKind;
	/** Opaque labels the opener attached (`open_session.context`), absent when none. */
	sessionContext?: SessionContext;
	/**
	 * Per-session auto-titling (`open_session.auto_title`). When set, this session
	 * ignores the host-wide `--auto-title-sessions` / appMode default.
	 */
	autoTitle?: boolean;
	/** Per-session prompt surface (`open_session.promptSurface`); absent means `SENPI_PROMPT_SURFACE`. */
	promptSurface?: PromptSurface;
	/** Per-session browser engine (`open_session.browserEngine`); absent means none was chosen. */
	browserEngine?: BrowserEngine;
	/**
	 * Per-session retry fallback (`open_session.retryFallback`): applied to THIS session's settings as an
	 * in-memory override that is never written to a settings file, so one session's chain never reaches
	 * another session on the host or the user's settings. Absent means the host's settings decide.
	 */
	retryFallback?: SessionRetryFallbackProfile;
	/** Per-session instructions and tool policy (`open_session.persona`); they narrow the host's own flags. */
	persona?: SessionPersona;
	/** `none` (`open_session.persistence`, senpi#7567): memory only; no switch, import or persist ever gives it a file. */
	persistence?: SessionPersistence;
	/** The opener asked that only the run's designated answerer resolve its prompts (senpi#7572); never the key. */
	designatedAnswerer?: boolean;
	/**
	 * Per-session caller env (`open_session.env`, senpi#4381): the variables THIS session's tool
	 * subprocesses see on top of the process environment. Never the host's own, never another session's.
	 */
	sessionEnv?: Readonly<Record<string, string>>;
	/**
	 * The telemetry answer of the caller that opened this session over the wire (`open_session.telemetry`,
	 * senpi#7446); absent for a classic launch, whose own settings answer for it.
	 */
	telemetryConsent?: TelemetryConsent;
}

/**
 * Hands a session its callers' verdict. Optional on the session surface: an embedder's or a suite's stand-in session
 * implements only what it needs, and a session without the hook produces no caller-attributed telemetry to gate.
 */
function applyTelemetryCallers(session: AgentSession, verdict: TelemetryCallersVerdict): void {
	if (typeof session.setTelemetryCallers === "function") session.setTelemetryCallers(verdict);
}

/** The fallback policy one session runs with, chosen by its opener (e.g. a task child's own chain). */
export interface SessionRetryFallbackProfile {
	readonly modelFallback: boolean;
	/** Chain key (selector, optionally `:thinking`) to its ordered fallback selectors. */
	readonly fallbackChains: Readonly<Record<string, readonly string[]>>;
	/** `retry.modelConfigFallback` for this session; omitted keeps the settings value. */
	readonly modelConfigFallback?: boolean;
}

/** Overlays a session's fallback policy on its settings in memory: never saved, never shared. */
export function applyRetryFallbackProfile(
	settingsManager: SettingsManager,
	profile: SessionRetryFallbackProfile,
): void {
	settingsManager.applyOverrides({
		retry: {
			modelFallback: profile.modelFallback,
			fallbackChains: Object.fromEntries(
				Object.entries(profile.fallbackChains).map(([key, entries]) => [key, [...entries]]),
			),
			...(profile.modelConfigFallback === undefined ? {} : { modelConfigFallback: profile.modelConfigFallback }),
		},
	});
}

/**
 * Creates a full runtime for a target cwd and session manager.
 *
 * The factory closes over process-global fixed inputs, recreates cwd-bound
 * services for the effective cwd, resolves session options against those
 * services, and finally creates the AgentSession.
 */
export type CreateAgentSessionRuntimeFactory = (options: {
	cwd: string;
	agentDir: string;
	mcpRegistry?: HostMcpRegistry;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	projectTrustContext?: ProjectTrustContext;
	launchProfile?: Readonly<AgentSessionLaunchProfile>;
}) => Promise<CreateAgentSessionRuntimeResult>;

/**
 * Thrown when /import references a JSONL file path that does not exist.
 */
export class SessionImportFileNotFoundError extends Error {
	readonly filePath: string;

	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}

function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") {
		return content;
	}

	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/**
 * Owns the current AgentSession plus its cwd-bound services.
 *
 * Session replacement methods tear down the current runtime first, then create
 * and apply the next runtime. If creation fails, the error is propagated to the
 * caller. The caller is responsible for user-facing error handling.
 */
export class AgentSessionRuntime {
	private rebindSession?: (session: AgentSession) => Promise<void>;
	private beforeSessionInvalidate?: () => void;
	private afterSessionSwap?: () => void;
	private readonly sessionReplaceListeners = new Set<() => void>();
	private _session: AgentSession;
	private _services: AgentSessionServices;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private _diagnostics: AgentSessionRuntimeDiagnostic[];
	private _modelFallbackMessage?: string;
	private _launchProfile?: Readonly<AgentSessionLaunchProfile>;
	private _telemetryCallers: TelemetryCallersVerdict;
	// Advertises the open session file to other processes so none moves it out from under this one.
	private _sessionHold?: SessionHold;
	private _removedOnReplacement?: {
		oldRunner: ExtensionRunner;
		oldIdentities: Array<{ path: string; resolvedPath: string }>;
		reason: SessionShutdownEvent["reason"];
	};

	constructor(
		_session: AgentSession,
		_services: AgentSessionServices,
		createRuntime: CreateAgentSessionRuntimeFactory,
		_diagnostics: AgentSessionRuntimeDiagnostic[] = [],
		_modelFallbackMessage?: string,
		launchProfile?: Readonly<AgentSessionLaunchProfile>,
		sessionHold?: SessionHold,
	) {
		this._session = _session;
		this._services = _services;
		this.createRuntime = createRuntime;
		this._diagnostics = _diagnostics;
		this._modelFallbackMessage = _modelFallbackMessage;
		this._launchProfile = launchProfile;
		this._telemetryCallers = openingCallersVerdict(launchProfile?.telemetryConsent);
		applyTelemetryCallers(_session, this._telemetryCallers);
		markHostDefaultPresetFlag(_session, launchProfile);
		applyClientPermissionMode(_session, clientNamedPreset(launchProfile), { announce: false });
		// Taken by the async creator (the holder record needs the async boot instant); the constructor never touches it.
		this._sessionHold = sessionHold;
	}

	/** Stops advertising the open session to other processes; a runtime that replaces this one holds its own. */
	releaseSessionHold(): void {
		this._sessionHold?.release();
		this._sessionHold = undefined;
	}

	/** A speculative host session becomes durable only when a caller claims its already-built runtime. */
	async persistSession(): Promise<void> {
		assertSessionPersistable(this._launchProfile, "be persisted");
		await this.session.sessionManager.enablePersistence();
		// A labelled session built before it had a file holds its refusal in memory; the claim waits until it is on disk.
		if (refusesApprovals(this._launchProfile?.sessionContext)) await recordOpenerRefusal(this.session.sessionManager);
		this._sessionHold ??= await holdActiveSession(
			this.session.sessionManager,
			false,
			this._launchProfile?.holderEndpoint,
		);
	}

	get services(): AgentSessionServices {
		return this._services;
	}

	get session(): AgentSession {
		return this._session;
	}

	get cwd(): string {
		return this._services.cwd;
	}

	get diagnostics(): readonly AgentSessionRuntimeDiagnostic[] {
		return this._trustChangeDiagnostics.length === 0
			? this._diagnostics
			: [...this._diagnostics, ...this._trustChangeDiagnostics];
	}

	get modelFallbackMessage(): string | undefined {
		return this._modelFallbackMessage;
	}

	get launchProfile(): Readonly<AgentSessionLaunchProfile> | undefined {
		return this._launchProfile;
	}

	/** Moves this session to another prompt surface; later replacements (switch, new, fork) keep it. */
	setPromptSurface(surface: PromptSurface): void {
		this._launchProfile = Object.freeze({ ...(this._launchProfile ?? { cwd: this.cwd }), promptSurface: surface });
		this._session.setPromptSurface(surface);
	}

	/** Moves this session to another browser engine; later replacements (switch, new, fork) keep it. */
	setBrowserEngine(engine: BrowserEngine): void {
		this._launchProfile = Object.freeze({ ...(this._launchProfile ?? { cwd: this.cwd }), browserEngine: engine });
		this._session.setBrowserEngine(engine);
	}

	/**
	 * Moves this session to another permission preset (a later `open_session.permissionPreset`): the
	 * permission extension enforces it from the next tool call, and later replacements (switch, new,
	 * fork) keep it.
	 */
	setPermissionPreset(preset: string): void {
		this._launchProfile = withClientPreset(this._launchProfile ?? { cwd: this.cwd }, preset);
		this._session.extensionRunner.setFlagValue("permission-preset", preset);
		// While a replacement is in flight (or after one failed) the live session is the disposed one:
		// nothing may rebuild it. The preset is recorded above, and apply() syncs the next replacement to
		// it before that one goes live. There is no flag to clear: the check is the session itself.
		if (this._session !== this._disposedSession) {
			this.syncFullAccessTrust(this._session, preset);
			applyClientPermissionMode(this._session, preset, { announce: true });
		}
	}

	/** The session teardownCurrent disposed; it stays the live session only until apply() installs a replacement. */
	private _disposedSession: AgentSession | undefined;

	/**
	 * Keeps a Full-access-only project trust in step with the preset (senpi#3414, #3420). Leaving Full
	 * access withdraws it, unless the user has since saved "trust"; going back restores it, unless the
	 * user saved "do not trust". Either way the session's runtime is rebuilt so project extensions,
	 * skills, hooks and MCP servers load or unload, and nothing can cancel that rebuild. The trust is
	 * never saved. The saved decision includes the one a linked git worktree inherits from its main
	 * checkout (senpi#4388), which is read asynchronously, so each sync runs after the previous one and
	 * becomes `projectTrustChange` at once. A sync that fails (an unreadable trust store) is recorded as a
	 * diagnostic and never blocks the next one. Returns when the sync, and any rebuild it started, has settled.
	 */
	private syncFullAccessTrust(session: AgentSession, preset: string): Promise<void> {
		const settings = session.settingsManager;
		const change = this._projectTrustChange
			.then(async () => {
				// The session's own project: a replacement can belong to another project than the retired one (#3420 review).
				const saved = await getSavedProjectTrust(
					new ProjectTrustStore(this.services.agentDir),
					session.sessionManager.getCwd(),
				);
				// The session may have been retired while the decision was read; a retired session is never rebuilt.
				if (session === this._disposedSession) return;
				// The trust always follows the preset. The session is rebuilt only when that can change what it loads: a
				// session whose loader never saw gated content under trust, in a folder that has none now, has nothing to
				// load or unload either way, and a rebuild would only race the prompt that follows the preset change.
				const loader = session.resourceLoader;
				const nothingToRebuild = async (): Promise<boolean> =>
					loader instanceof DefaultResourceLoader &&
					!loader.hasLoadedProjectContent() &&
					(await listTrustGatedProjectContentAsync(session.sessionManager.getCwd(), session.agentDir)).length ===
						0;
				if (preset !== "full-access" && settings.isTrustFromFullAccess() && saved !== true) {
					settings.setProjectTrusted(false);
				} else if (preset === "full-access" && settings.canRestoreFullAccessTrust() && saved !== false) {
					settings.setProjectTrusted(true);
				} else return;
				if (await nothingToRebuild()) return;
				await session.applyProjectTrustChange().catch((error: unknown) => {
					this._trustChangeDiagnostics = [
						...this._trustChangeDiagnostics,
						{
							type: "error",
							message: `Updating project code after a Full access change failed: ${String(error)}`,
						},
					];
				});
			})
			.catch((error: unknown) => {
				this._trustChangeDiagnostics = [
					...this._trustChangeDiagnostics,
					{
						type: "error",
						message: `Reading the project trust after a Full access change failed: ${String(error)}`,
					},
				];
			});
		this._projectTrustChange = change;
		return change;
	}

	/** Settles when the rebuild that followed a Full-access trust change has finished. */
	get projectTrustChange(): Promise<void> {
		return this._projectTrustChange;
	}

	/**
	 * Runs `task` after every trust change already started here and before any started later (senpi#6176), so an
	 * explicit trust decision and a Full access sync never read each other's saved value mid-change.
	 */
	runInProjectTrustChangeOrder<T>(task: () => Promise<T>): Promise<T> {
		const run = this._projectTrustChange.then(task);
		this._projectTrustChange = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private _projectTrustChange: Promise<void> = Promise.resolve();
	/** Failed trust rebuilds; kept across session replacement so the error stays visible. */
	private _trustChangeDiagnostics: AgentSessionRuntimeDiagnostic[] = [];

	/**
	 * Gives this process's sessions their fallback policy (`set_retry_fallback`); later replacements
	 * (switch, new, fork) keep it. Callers set it before the first turn: a chain never changes under a
	 * retry already in flight.
	 */
	setRetryFallback(profile: SessionRetryFallbackProfile): void {
		const retryFallback = Object.freeze({
			modelFallback: profile.modelFallback,
			fallbackChains: Object.freeze(
				Object.fromEntries(
					Object.entries(profile.fallbackChains).map(([key, entries]) => [key, Object.freeze([...entries])]),
				),
			),
			...(profile.modelConfigFallback === undefined ? {} : { modelConfigFallback: profile.modelConfigFallback }),
		});
		this._launchProfile = Object.freeze({ ...(this._launchProfile ?? { cwd: this.cwd }), retryFallback });
		applyRetryFallbackProfile(this._session.settingsManager, retryFallback);
	}

	/** The callers' half of the telemetry decision, as the host recomputes it (senpi#7446); replacements keep it. */
	setTelemetryCallers(verdict: TelemetryCallersVerdict): void {
		this._telemetryCallers = verdict;
		applyTelemetryCallers(this._session, verdict);
	}

	setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}

	/**
	 * Called in the same synchronous step that makes a replacement's session the current one, before anything can run
	 * against it: a host that keeps its own record of the session behind a handle brings that record in line here.
	 */
	setAfterSessionSwap(afterSessionSwap?: () => void): void {
		this.afterSessionSwap = afterSessionSwap;
	}

	/**
	 * Set a synchronous callback that runs after `session_shutdown` handlers finish
	 * but before the current session is invalidated.
	 *
	 * This is for host-owned UI teardown that must not yield to the event loop,
	 * such as detaching extension-provided TUI components before the old extension
	 * context becomes stale.
	 */
	setBeforeSessionInvalidate(beforeSessionInvalidate?: () => void): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
	}

	/**
	 * Run `listener` synchronously while the current session is REPLACED (new, switch, fork, resume), after
	 * `session_shutdown` handlers and before the outgoing session is disposed, so it can still write to that
	 * transcript. Unlike `setBeforeSessionInvalidate` it never runs from `dispose()`, and any number of
	 * listeners coexist. Returns the function that removes it.
	 */
	onBeforeSessionReplace(listener: () => void): () => void {
		this.sessionReplaceListeners.add(listener);
		return () => {
			this.sessionReplaceListeners.delete(listener);
		};
	}

	/** Attachment transitions are ordered by the RPC entry's lifecycle mutex. */
	async emitAttachmentEvent(type: "session_parked" | "session_resumed"): Promise<void> {
		const runner = this.session.extensionRunner;
		if (runner.hasHandlers(type)) await runner.emit({ type });
	}

	private async emitBeforeSwitch(
		reason: "new" | "resume",
		targetSessionFile?: string,
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionFile,
		});
		return { cancelled: result?.cancel === true };
	}

	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		return { cancelled: result?.cancel === true };
	}

	private async teardownCurrent(
		reason: SessionShutdownEvent["reason"],
		targetSessionFile?: string,
		targetSessionId?: string,
	): Promise<void> {
		const mark = (label: string): void => {
			if (reason === "resume") time(label, "switch");
		};
		// Settle the active response before replacement so the outgoing turn and
		// any completed tool results are persisted to the old session. The abort names the
		// replacement, so a client sees why its running turn ended before `session_replaced` arrives.
		await this.session.abort(
			reason === "new" || reason === "fork" || reason === "resume"
				? {
						cause: {
							kind: "session_replaced",
							reason,
							...(targetSessionFile === undefined ? {} : { targetSessionFile }),
							...(targetSessionId === undefined ? {} : { targetSessionId }),
						},
					}
				: undefined,
		);
		mark("abort");
		const oldRunner = this.session.extensionRunner;
		// Test hosts and partial runner implementations may lack identity introspection;
		// skip removal reporting there rather than break the replacement itself.
		if (typeof oldRunner.getExtensionIdentities === "function") {
			this._removedOnReplacement = {
				oldRunner,
				oldIdentities: oldRunner.getExtensionIdentities(),
				reason,
			};
		}
		await emitSessionShutdownEvent(oldRunner, {
			type: "session_shutdown",
			reason,
			targetSessionFile,
		});
		mark("shutdown");
		for (const listener of [...this.sessionReplaceListeners]) listener();
		this.beforeSessionInvalidate?.();
		const replaced = this.session.sessionManager;
		this.session.dispose();
		this._disposedSession = this.session;
		// As in dispose(): the replaced session's tool child has stopped and its commands are swept before replacement.
		await this.session.whenToolChildClosed();
		// Nothing writes to the replaced manager once its session is disposed, so the
		// shared host may hand its session file to another worker.
		unregisterSessionWriter(replaced);
		this.releaseSessionHold();
		mark("dispose");
	}

	private async reportRemovedExtensions(): Promise<void> {
		const pending = this._removedOnReplacement;
		this._removedOnReplacement = undefined;
		if (!pending) return;
		const newRunner = this.session.extensionRunner;
		if (typeof newRunner.getExtensionIdentities !== "function") return;
		const newResolvedPaths = new Set(newRunner.getExtensionIdentities().map((extension) => extension.resolvedPath));
		const removed = pending.oldIdentities.filter((extension) => !newResolvedPaths.has(extension.resolvedPath));
		if (removed.length === 0) return;
		await pending.oldRunner.emit({ type: "session_extensions_removed", reason: pending.reason, removed });
	}

	private async apply(result: CreateAgentSessionRuntimeResult, hold?: SessionHold): Promise<void> {
		// Every apply installs a replacement: from here the runtime's profile no longer carries the opener's label.
		this._launchProfile = withRuntimePersona(
			replacementLaunchProfile(this._launchProfile),
			result.persona,
			result.session.sessionManager.getCwd(),
		);
		this._sessionHold =
			hold ?? (await holdActiveSession(result.session.sessionManager, false, this._launchProfile?.holderEndpoint));
		// The replacement was built from the profile read before its runtime was created; an attach
		// that moved a setting while it was being built reached only the retired session (senpi#2842).
		// Its project trust follows the CURRENT preset before it goes live: a replacement built while the
		// session was still Full access must not be reachable with that trust's project code (#3420). A
		// preset change that lands while that rebuild runs reaches only the retired session, so sync
		// again until the preset stops moving, then install the profile read last.
		let syncedPreset: string | undefined;
		while (
			this._launchProfile?.permissionPreset !== undefined &&
			this._launchProfile.permissionPreset !== syncedPreset
		) {
			syncedPreset = this._launchProfile.permissionPreset;
			await this.syncFullAccessTrust(result.session, syncedPreset);
		}
		const profile = this._launchProfile;
		this._session = result.session;
		this.afterSessionSwap?.();
		if (profile?.permissionPreset !== undefined)
			this._session.extensionRunner.setFlagValue("permission-preset", profile.permissionPreset);
		markHostDefaultPresetFlag(this._session, profile);
		applyClientPermissionMode(this._session, clientNamedPreset(profile), { announce: false });
		if (profile?.promptSurface !== undefined) this._session.setPromptSurface(profile.promptSurface);
		if (profile?.browserEngine !== undefined) this._session.setBrowserEngine(profile.browserEngine);
		applyTelemetryCallers(this._session, this._telemetryCallers);
		this._services = result.services;
		this._diagnostics = result.diagnostics;
		this._modelFallbackMessage = result.modelFallbackMessage;
		await this.reportRemovedExtensions();
	}

	private async finishSessionReplacement(withSession?: (ctx: ReplacedSessionContext) => Promise<void>): Promise<void> {
		if (this.rebindSession) {
			await this.rebindSession(this.session);
		}
		if (withSession) {
			await withSession(this.session.createReplacedSessionContext());
		}
	}

	async switchSession(
		sessionPath: string,
		options?: {
			cwdOverride?: string;
			withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		},
	): Promise<{ cancelled: boolean }> {
		assertSessionPersistable(this._launchProfile, "switch to a session file");
		resetTimings("switch");
		const beforeResult = await this.emitBeforeSwitch("resume", sessionPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}
		time("beforeSwitch", "switch");

		const previousSessionFile = this.session.sessionFile;
		const sessionManager = SessionManager.open(sessionPath, undefined, options?.cwdOverride);
		await sessionManager.adoptHomeSessionDir();
		await assertSessionCwdExists(sessionManager, this.cwd);
		// Held before the current session is torn down: a session being moved fails the switch here.
		const hold = await holdActiveSession(
			sessionManager,
			await wasFlushed(sessionManager),
			this._launchProfile?.holderEndpoint,
		);
		time("open", "switch");
		try {
			await this.teardownCurrent("resume", sessionManager.getSessionFile(), sessionManager.getSessionId());
			await this.apply(
				await this.createRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
					projectTrustContext: options?.projectTrustContextFactory?.(sessionManager.getCwd()),
					launchProfile: replacementLaunchProfile(this._launchProfile),
				}),
				hold,
			);
		} catch (error) {
			if (this._sessionHold !== hold) hold?.release();
			throw error;
		}
		time("apply", "switch");
		await this.finishSessionReplacement(options?.withSession);
		time("rebind", "switch");
		return { cancelled: false };
	}

	async newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("new");
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		const sessionDir = this.session.sessionManager.getHomeSessionDir();
		const sessionManager = this.session.sessionManager.isPersisted()
			? SessionManager.create(this.cwd, sessionDir)
			: SessionManager.inMemory(this.cwd);
		if (options?.parentSession) {
			sessionManager.newSession({ parentSession: options.parentSession });
		}

		await this.teardownCurrent("new", sessionManager.getSessionFile(), sessionManager.getSessionId());
		await this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile },
				launchProfile: replacementLaunchProfile(this._launchProfile),
			}),
		);
		if (options?.setup) {
			await options.setup(this.session.sessionManager);
			await this.session.refreshContext();
		}
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false };
	}

	async fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean; selectedText?: string }> {
		const position = options?.position ?? "before";
		const beforeResult = await this.emitBeforeFork(entryId, { position });
		if (beforeResult.cancelled) {
			return { cancelled: true };
		}
		let targetLeafId: string | null;
		let selectedText: string | undefined;

		const selectedEntry = await this.session.sessionManager.getEntry(entryId);
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}

		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
			selectedText = extractUserMessageText(selectedEntry.message.content);
		}

		const previousSessionFile = this.session.sessionFile;
		if (this.session.sessionManager.isPersisted()) {
			const currentSessionFile = this.session.sessionFile;
			if (!currentSessionFile) {
				throw new Error("Persisted session is missing a session file");
			}
			const sessionDir = this.session.sessionManager.getHomeSessionDir();
			if (!targetLeafId) {
				const sessionManager = SessionManager.create(this.cwd, sessionDir);
				sessionManager.newSession({ parentSession: currentSessionFile });
				await this.teardownCurrent("fork", sessionManager.getSessionFile(), sessionManager.getSessionId());
				await this.apply(
					await this.createRuntime({
						cwd: this.cwd,
						agentDir: this.services.agentDir,
						sessionManager,
						sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
						launchProfile: replacementLaunchProfile(this._launchProfile),
					}),
				);
				await this.finishSessionReplacement(options?.withSession);
				return { cancelled: false, selectedText };
			}

			if (!existsSync(currentSessionFile)) {
				throw new Error("This session has not been saved yet. Send a message before cloning or forking it.");
			}
			const sessionManager = SessionManager.open(currentSessionFile, sessionDir);
			const forkedSessionPath = await sessionManager.createBranchedSession(targetLeafId);
			if (!forkedSessionPath) {
				throw new Error("Failed to create forked session");
			}
			await this.teardownCurrent("fork", sessionManager.getSessionFile(), sessionManager.getSessionId());
			await this.apply(
				await this.createRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
					launchProfile: replacementLaunchProfile(this._launchProfile),
				}),
			);
			await this.finishSessionReplacement(options?.withSession);
			return { cancelled: false, selectedText };
		}

		const sessionManager = this.session.sessionManager;
		// The in-memory fork reuses this manager and gets its new id only after the old turn is torn down,
		// so the replacement is named without an id it does not have yet.
		await this.teardownCurrent("fork");
		if (!targetLeafId) {
			sessionManager.newSession({ parentSession: previousSessionFile });
		} else {
			await sessionManager.createBranchedSession(targetLeafId);
		}
		await this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
				launchProfile: replacementLaunchProfile(this._launchProfile),
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false, selectedText };
	}

	/**
	 * Import a session JSONL file and switch runtime state to the imported session.
	 *
	 * @returns `{ cancelled: true }` when cancelled by `session_before_switch`, otherwise `{ cancelled: false }`.
	 * @throws {SessionImportFileNotFoundError} When the input path does not exist.
	 * @throws {MissingSessionCwdError} When the imported session cwd cannot be resolved and no override is provided.
	 */
	async importFromJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		assertSessionPersistable(this._launchProfile, "import a session file");
		const resolvedPath = resolvePath(inputPath);
		if (!existsSync(resolvedPath)) {
			throw new SessionImportFileNotFoundError(resolvedPath);
		}

		const sessionDir = this.session.sessionManager.getHomeSessionDir();
		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}

		let destinationPath = join(sessionDir, basename(resolvedPath));
		const sourceAlreadyStored = resolve(destinationPath) === resolvedPath;
		if (!sourceAlreadyStored) {
			const { name, ext } = parse(destinationPath);
			let suffix = 1;
			while (existsSync(destinationPath)) {
				destinationPath = join(sessionDir, `${name}-${suffix++}${ext}`);
			}
		}
		const beforeResult = await this.emitBeforeSwitch("resume", destinationPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		reserveSessionWrite(destinationPath);
		if (!sourceAlreadyStored) {
			copyFileSync(resolvedPath, destinationPath, constants.COPYFILE_EXCL);
		}

		const sessionManager = SessionManager.open(destinationPath, sessionDir, cwdOverride);
		await assertSessionCwdExists(sessionManager, this.cwd);
		await this.teardownCurrent("resume", sessionManager.getSessionFile(), sessionManager.getSessionId());
		await this.apply(
			await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
				launchProfile: replacementLaunchProfile(this._launchProfile),
			}),
		);
		await this.finishSessionReplacement();
		return { cancelled: false };
	}

	/**
	 * Abort the active run, waiting at most the #3711 quit budget. Arming the budget first makes this wait count
	 * against the same total the `session_shutdown` handlers share, so a turn held by an extension cannot delay quit
	 * past it.
	 */
	private async endActiveRunWithinQuitBudget(processExit: boolean): Promise<void> {
		if (processExit) this.session.extensionRunner.armProcessExitBudget();
		const budgetMs = this.services.settingsManager.getSessionShutdownQuitBudgetMs();
		if (budgetMs === 0) {
			await this.session.abort();
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.session.abort(),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, budgetMs);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/**
	 * `processExit`: the caller exits the process right after, so quit-time handlers share the total quit budget
	 * (senpi#3711). An RPC host closing one session leaves it unset and keeps only the per-handler limits.
	 */
	async dispose(options: { readonly processExit?: boolean; readonly endActiveRun?: boolean } = {}): Promise<void> {
		// A person quitting ends the active run first, as teardownCurrent() does (senpi#5753). Otherwise
		// `session_shutdown` tears extension resources down under a running tool and the loop sends that failure
		// to the model in one more request. Host closes keep their own bounded abort handling.
		if (options.endActiveRun === true) await this.endActiveRunWithinQuitBudget(options.processExit === true);
		await emitSessionShutdownEvent(
			this.session.extensionRunner,
			{ type: "session_shutdown", reason: "quit", ...(this.session.closedOnRequest ? { closed: true } : {}) },
			options,
		);
		this.beforeSessionInvalidate?.();
		this.session.dispose();
		await this.session.whenToolChildClosed();
		this.releaseSessionHold();
	}
}

// A persisted session is written to disk with its first assistant message, so one that has an
// assistant message and no file was moved away after it was read.
// Streamed, and stopped at the first assistant message: `getEntries()` held every body of the session at once on every
// open (omo#15434).
async function wasFlushed(sessionManager: SessionManager): Promise<boolean> {
	for await (const entry of sessionManager.entries()) {
		if (entry.type === "message" && entry.message.role === "assistant") return true;
	}
	return false;
}

async function holdActiveSession(
	sessionManager: SessionManager,
	expectExisting: boolean,
	holderEndpoint?: SessionHolderEndpoint,
): Promise<SessionHold | undefined> {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionManager.isPersisted() || sessionFile === undefined) return undefined;
	return holdSessionFile(sessionFile, sessionManager.getSessionId(), {
		cwd: sessionManager.getCwd(),
		expectExisting,
		holderEndpoint,
	});
}

/**
 * Create the initial runtime from a runtime factory and initial session target.
 *
 * The same factory is stored on the returned AgentSessionRuntime and reused for
 * later /new, /resume, /fork, and import flows.
 */
export async function createAgentSessionRuntime(
	createRuntime: CreateAgentSessionRuntimeFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionManager;
		sessionStartEvent?: SessionStartEvent;
		launchProfile?: Readonly<AgentSessionLaunchProfile>;
	},
): Promise<AgentSessionRuntime> {
	await assertSessionCwdExists(options.sessionManager, options.cwd);
	const result = await createRuntime(options);
	const hold = await holdRuntimeSession(result.session.sessionManager, options.launchProfile?.holderEndpoint);
	try {
		return new AgentSessionRuntime(
			result.session,
			result.services,
			createRuntime,
			result.diagnostics,
			result.modelFallbackMessage,
			withRuntimePersona(options.launchProfile, result.persona, options.cwd),
			hold,
		);
	} catch (error) {
		// A runtime that never came to exist cannot release the hold taken for it.
		hold?.release();
		throw error;
	}
}

/**
 * Takes the hold a new runtime for `sessionManager`'s session carries. The caller passes it to the constructor and
 * releases it itself if the runtime is never handed over.
 */
export async function holdRuntimeSession(
	sessionManager: SessionManager,
	holderEndpoint?: SessionHolderEndpoint,
): Promise<SessionHold | undefined> {
	return holdActiveSession(sessionManager, await wasFlushed(sessionManager), holderEndpoint);
}

export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
