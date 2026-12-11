import { join } from "node:path";
import { encodedSessionId } from "../../../session-sidecar-store.ts";
import { EXTENSION_RPC_SUBSCRIBED_CHANNEL } from "../../../event-bus.ts";
import { SettingsManager } from "../../../settings-manager.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import { isAnthropicBashEnabled } from "../anthropic-bash/index.ts";
import { resolveBashTimeoutDefaults } from "../bash-timeout/timeout.ts";
import { isEvalOnlyRouting } from "../eval-only-routing.ts";
import { activeSharedSections } from "../prompt-preset/active-preset.ts";
import {
	buildToolContext,
	bundleSinks,
	createBundle,
	replayTerminalState,
	sessionKeyOf,
	type TerminalExtensionState,
} from "./extension-state.ts";
import { currentLeaseToken, releaseTerminalLease, retireLeaseToken } from "./manifest-lease.ts";
import { MonitorNotifier, type MonitorSpillResult } from "./monitor-notify.ts";
import { monitorsDurable, publishMonitorWakeState } from "./monitor-wake-state.ts";
import { appendMonitorOverflow } from "./monitor-overflow-file.ts";
import { terminalStateDir } from "./monitor-state-dir.ts";
import { MONITOR_STATUS_KEY } from "./monitor-status.ts";
import { MonitorStatusTicker } from "./monitor-status-ticker.ts";
import { TerminalNotifier, type TerminalNotifierDeps } from "./notify.ts";
import { buildTerminalPromptSection } from "./prompt.ts";
import { createDigestSlot, registerRestoreDigestRenderer } from "./restore-digest.ts";
import { detachPersistence, flushRestoreDigest, startPersistence, stopPersistence } from "./restore-session.ts";
import { claimParkedBundle, parkBundle, teardownParkedBundle } from "./session-bundle.ts";
import { loadTerminalSettings, TERMINAL_SETTINGS_DEFAULTS } from "./settings.ts";
import { TERMINAL_BASH_TOOL, TERMINAL_COMPANION_TOOLS } from "./shared.ts";
import { TerminalManifestWriter } from "./terminal-manifest.ts";
import { createPtyBashTool } from "./tools/bash.ts";
import { createBashInputTool } from "./tools/bash-input.ts";
import { createBashOutputTool } from "./tools/bash-output.ts";
import { createBashResizeTool } from "./tools/bash-resize.ts";
import { TERMINAL_CHILD_JOB_KINDS, terminalChildJob } from "./tools/child-placement.ts";
import { stopAllTerminalWork } from "./stop-all.ts";
import { createKillBashTool } from "./tools/kill-bash.ts";
import { resolveForegroundWindowSeconds } from "./tools/foreground-window.ts";
import { bindTerminalManifestWriter, createMonitorTool } from "./tools/monitor.ts";

/**
 * Only paced (persistent command) watches of a session with a durable state dir get an overflow file.
 * A failing file is reported once per monitor, not once per spilled chunk.
 */
function spillMonitorOverflow(
	state: TerminalExtensionState,
	warned: Set<string>,
	id: string,
	lines: readonly string[],
): MonitorSpillResult | undefined {
	const terminalDir = terminalStateDir(state.ctx);
	const monitorId = state.bundle?.manager.monitorIdOf(id);
	if (terminalDir === undefined || monitorId === undefined || state.bundle?.monitors.wakePacing(id) === undefined)
		return undefined;
	try {
		return appendMonitorOverflow(terminalDir, monitorId, lines);
	} catch (error) {
		if (warned.has(monitorId)) return undefined;
		warned.add(monitorId);
		state.ctx?.ui?.notify?.(
			`Could not write the overflow file of ${monitorId}: ${error instanceof Error ? error.message : String(error)}`,
			"warning",
		);
		return undefined;
	}
}

function shouldStepAside(ctx: ExtensionContext | undefined): boolean {
	return isAnthropicBashEnabled() && ctx?.model?.api === "anthropic-messages";
}

/**
 * Keep the tool surface consistent with anthropic-bash. When native Anthropic bash is active,
 * the provider replaces the PTY `bash` function, but the companions stay active because `monitor`
 * creates its own PTY session and bash_output/input/resize/kill operate on that shared registry.
 * Otherwise the PTY `bash` + companions are (re)activated. Re-evaluated on session_start AND
 * model_select.
 */
function syncToolset(pi: ExtensionAPI, state: TerminalExtensionState): void {
	const stepAside = shouldStepAside(state.ctx);
	const active = new Set(pi.getActiveTools());
	if (stepAside) {
		for (const companion of TERMINAL_COMPANION_TOOLS) active.add(companion);
		if (!state.noticeShown) {
			state.ctx?.ui.notify("native Anthropic bash active: monitor sessions remain available", "info");
			state.noticeShown = true;
		}
	} else {
		active.add(TERMINAL_BASH_TOOL);
		for (const companion of TERMINAL_COMPANION_TOOLS) active.add(companion);
		state.noticeShown = false;
	}
	state.steppedAside = stepAside;
	pi.setActiveTools([...active]);
}

/**
 * The completion and monitor notifiers of one extension generation. A session replaces them on every `session_start`;
 * a hand (H3) never gets one, so the generation's first pair notifies there: `pi.sendMessage` carries each notice to
 * the loop as a wake, and the loop applies the guards a session applies here (its mode, its model).
 */
function bindNotifiers(pi: ExtensionAPI, state: TerminalExtensionState): void {
	const sendMessage: TerminalNotifierDeps["sendMessage"] = (message, delivery) => pi.sendMessage(message, delivery);
	const loopRemote = () => pi.isLoopRemote();
	state.notifier = new TerminalNotifier({
		sendMessage,
		getContext: () => state.ctx,
		getMode: () => state.settings.notify,
		loopRemote,
	});
	state.monitorNotifier?.dispose();
	const overflowWarned = new Set<string>();
	state.monitorNotifier = new MonitorNotifier({
		sendMessage,
		getContext: () => state.ctx,
		getMode: () => state.settings.notify,
		loopRemote,
		getSettings: () => state.settings.monitor,
		wakesPerHour: (id) => {
			const pacing = state.bundle?.monitors.wakePacing(id);
			return pacing === undefined ? undefined : (pacing.wakesPerHour ?? state.settings.monitor.wakesPerHour);
		},
		spillOverflow: (id, lines) => spillMonitorOverflow(state, overflowWarned, id, lines),
	});
}

export function registerTerminalExtension(pi: ExtensionAPI): void {
	let reducedMotion = false;
	let agentBusy = false;
	let stopReplay: (() => void) | undefined;
	const state: TerminalExtensionState = {
		bundle: null,
		settings: TERMINAL_SETTINGS_DEFAULTS,
		notifier: null,
		monitorNotifier: null,
		statusTicker: new MonitorStatusTicker({
			render: (status) => {
				const ctx = state.ctx;
				ctx?.ui.setStatus(
					MONITOR_STATUS_KEY,
					status === undefined || ctx.mode !== "tui"
						? status
						: ctx.ui.theme.bg("selectedBg", ctx.ui.theme.fg("text", status)),
				);
			},
			// Pulse only in the TUI while the agent idles on its monitors; a busy turn already has
			// the working spinner, and non-TUI hosts would just receive extra status events.
			animate: () => !reducedMotion && !agentBusy && state.ctx?.mode === "tui",
		}),
		ctx: undefined,
		shellPath: undefined,
		steppedAside: false,
		noticeShown: false,
		lease: null,
		manifestWriter: null,
		ensurePersistence: null,
		recordedBackgroundIds: new Set(),
		keeper: null,
		digestSlot: createDigestSlot(),
		generation: 0,
		restoreInFlight: Promise.resolve(),
		onMonitorDurability: () => publishMonitorWakeState(pi, state),
		parked: false,
	};
	bindNotifiers(pi, state);
	const toolCtx = buildToolContext(pi, state);

	const onChild = <T extends object>(tool: T, kind: Parameters<typeof terminalChildJob>[1]) => ({
		...tool,
		placement: "child" as const,
		childJob: terminalChildJob(toolCtx, kind),
	});
	pi.registerTool(onChild(createPtyBashTool(toolCtx), TERMINAL_CHILD_JOB_KINDS.bash));
	pi.registerTool(onChild(createBashOutputTool(toolCtx), TERMINAL_CHILD_JOB_KINDS.output));
	pi.registerTool(onChild(createBashInputTool(toolCtx), TERMINAL_CHILD_JOB_KINDS.input));
	pi.registerTool(onChild(createBashResizeTool(toolCtx), TERMINAL_CHILD_JOB_KINDS.resize));
	pi.registerTool(onChild(createKillBashTool(toolCtx), TERMINAL_CHILD_JOB_KINDS.kill));
	pi.registerTool(createMonitorTool(toolCtx));
	registerRestoreDigestRenderer(pi);

	// A full stop (oh-my-openagent#14390): every session and watch ends, and the restore manifest is emptied so a
	// reopen brings none of them back (the same record a graceful close leaves). A restore still in flight finishes
	// first, as on a close, so no restored monitor is adopted after the manifest was emptied.
	pi.on("session_stop", async () => {
		await state.restoreInFlight;
		const described = new Map(state.bundle?.backgroundSnapshot().map((entry) => [entry.id, entry.description]));
		const { monitors, shells, failed } = await stopAllTerminalWork(toolCtx);
		await state.manifestWriter?.recordClosed();
		const named = shells.map((shell) => ({ ...shell, label: described.get(shell.id) ?? shell.label }));
		return { stopped: [...monitors, ...named], failed };
	});

	pi.on("session_start", async (event, ctx) => {
		state.ctx = ctx;
		const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
		state.settings = loadTerminalSettings(settingsManager);
		state.shellPath = settingsManager.getShellPath();
		reducedMotion = settingsManager.getReducedMotion();
		agentBusy = false;
		bindNotifiers(pi, state);
		const sessionKey = sessionKeyOf(ctx);
		if (event.reason === "reload") {
			const claimed = sessionKey === undefined ? undefined : claimParkedBundle(sessionKey);
			if (claimed) {
				await state.bundle?.teardown();
				state.bundle = claimed;
			}
		} else {
			if (sessionKey !== undefined) await teardownParkedBundle(sessionKey);
			await state.bundle?.teardown();
			state.bundle = createBundle(state);
		}
		state.bundle ??= createBundle(state);
		state.bundle.monitors.setRunawayGuard(state.settings.monitorRunaway);
		state.bundle.bind(bundleSinks(pi, state));
		stopReplay?.();
		stopReplay = pi.events?.on(EXTENSION_RPC_SUBSCRIBED_CHANNEL, (reply) => {
			if (typeof reply === "function" && state.bundle)
				replayTerminalState(state.bundle, monitorsDurable(state), (event) => reply(event));
		});
		const holdsLease = sessionKey !== undefined && currentLeaseToken(encodedSessionId(sessionKey)) !== undefined;
		if (event.reason === "reload" && holdsLease) {
			// Park/claim and the lease stay untouched: the same pid keeps holding it. The
			// reload generation only rebinds the recorder so manifest coverage continues.
			if (sessionKey !== undefined && terminalStateDir(ctx) !== undefined) {
				const writer = new TerminalManifestWriter({
					session: ctx.sessionManager,
					onPersistFailure: state.onMonitorDurability,
				});
				// SF-2: seed from disk so the first post-reload write keeps the pre-reload entries.
				await writer.seedFromDisk();
				state.manifestWriter = writer;
				state.recordedBackgroundIds.clear();
				bindTerminalManifestWriter(sessionKey, writer);
				state.onMonitorDurability();
			}
		} else if (sessionKey !== undefined && event.sizesOnly !== true) {
			// A sizes-only startup (`--print-prompt-sizes`) inspects; it never takes the session's terminal lease or
			// restores (and possibly kills) the processes its manifest names (senpi#4104).
			await startPersistence({ pi, state, toolCtx, sessionKey });
		}
		syncToolset(pi, state);
	});

	pi.on("agent_start", () => {
		agentBusy = true;
	});

	pi.on("agent_end", () => {
		agentBusy = false;
	});

	pi.on("session_parked", () => {
		state.parked = true;
		state.bundle?.monitors.setParked(true);
		state.statusTicker.stop();
	});

	pi.on("session_resumed", () => {
		state.parked = false;
		state.bundle?.monitors.setParked(false);
		if (state.bundle) state.statusTicker.sync(state.bundle.monitors.snapshot());
	});

	pi.on("model_select", async (event, ctx) => {
		state.ctx = { ...ctx, model: event.model };
		syncToolset(pi, state);
		flushRestoreDigest(pi, state);
	});

	pi.on("input", (event) => {
		if (event.source === "extension" || event.source === "session_control") return;
		state.monitorNotifier?.noteActivity();
		flushRestoreDigest(pi, state);
		const resumed = state.bundle?.monitors.resume() ?? [];
		if (resumed.length > 0) state.monitorNotifier?.resume(resumed.map((monitor) => monitor.id));
	});

	pi.on("tool_call", () => {
		state.monitorNotifier?.noteActivity();
	});

	pi.on(
		"before_agent_start",
		async (event, ctx) => {
			return {
				systemPrompt: `${event.systemPrompt}\n${buildTerminalPromptSection({
					evalOnly: isEvalOnlyRouting(pi),
					ptyBash: !state.steppedAside,
					sharedSections: activeSharedSections(ctx),
					foregroundWindowSeconds: resolveForegroundWindowSeconds(process.env),
					defaultTimeoutSeconds: resolveBashTimeoutDefaults(process.env).defaultSeconds,
				})}`,
			};
		},
		{ previewSafe: true, policySafe: true },
	);

	pi.on("session_shutdown", async (event, ctx) => {
		stopReplay?.();
		stopReplay = undefined;
		state.monitorNotifier?.dispose();
		state.monitorNotifier = null;
		state.notifier = null;
		state.statusTicker.stop();
		const sessionKey = sessionKeyOf(ctx) ?? sessionKeyOf(state.ctx);
		if (event.reason === "reload" && state.bundle && sessionKey !== undefined) {
			// Keep state.bundle referenced: exit listeners captured by this instance's tool
			// context still route through the shared bundle after the new owner claims it.
			// The lease is deliberately NOT released: the same pid keeps it across the reload.
			state.keeper?.stop();
			state.keeper = null;
			detachPersistence(state, sessionKey);
			state.bundle.park();
			await parkBundle(sessionKey, state.bundle);
			return;
		}
		const inheritedLease = state.lease === null;
		if (sessionKey !== undefined) await stopPersistence(state, sessionKey, event.closed === true);
		if (inheritedLease && sessionKey !== undefined) {
			const dir = terminalStateDir(ctx) ?? terminalStateDir(state.ctx);
			// A reload generation inherits the pre-reload lease without re-acquiring it;
			// releasing by (path, own pid) removes exactly that file and no foreign holder's.
			if (dir !== undefined) {
				const token = currentLeaseToken(encodedSessionId(sessionKey));
				if (token !== undefined) retireLeaseToken(token);
				await releaseTerminalLease({
					path: join(dir, `${encodedSessionId(sessionKey)}.lease`),
					pid: process.pid,
					...(token === undefined ? {} : { token }),
				});
			}
		}
		const bundle = state.bundle;
		state.bundle = null;
		await bundle?.teardown();
		if (sessionKey !== undefined) await teardownParkedBundle(sessionKey);
	});
}

export default registerTerminalExtension;
