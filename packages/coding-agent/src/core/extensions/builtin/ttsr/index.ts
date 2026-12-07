import { isSealedHookAnswer } from "../mistral-sub/seal.ts";
import { getKeybindings } from "@earendil-works/pi-tui";

import { enginePauseHistory } from "../../../engine-paused.ts";
import { createSessionLogger } from "../../../session-log.ts";
import type { AgentEndEvent, ExtensionAPI, ExtensionContext, MessageUpdateEvent } from "../../types.ts";
import {
	appendRuleActivation,
	registerRuleActivationRenderer,
	type TtsrActivationDetails,
} from "../rule-activation/index.ts";
import { BUILTIN_TTSR_RULES } from "./builtin-rules.ts";
import { registerTtsrCommands, type TtsrPublicState } from "./commands.ts";
import { claimAbort, createGenerationState, markUserCancelled } from "./coordinator.ts";
import { REPETITIVE_TURNS_RULE_NAME } from "./detectors/repetitive-turns.ts";
import { discoverTtsrRulesSync } from "./discovery.ts";
import {
	correctedRules,
	TTSR_LOOP_STOPPED_ENTRY_TYPE,
	TTSR_LOOP_STOPPED_EVENT,
	ttsrLoopStoppedNotice,
} from "./follow-up-limit.ts";
import { injectedTtsrRules } from "./injected-history.ts";
import { TtsrManager } from "./manager.ts";
import { getTtsrStreamDelta } from "./message-update.ts";
import { REPETITIVE_TURNS_RULE_CONTENT } from "./prompts.ts";
import { buildNudgeMessage, type TtsrNudgeMessage } from "./remediation.ts";
import { collectAssistantText, persistedAssistantTexts, RepetitiveTurnsLane } from "./repetitive-turns-lane.ts";
import { compileRuleCondition } from "./rule-condition.ts";
import { buildStreamRemediation } from "./stream-remediation.ts";
import {
	DEFAULT_TTSR_SETTINGS,
	type DetectionResolution,
	type GenerationDetectionState,
	TTSR_INJECTION_CUSTOM_TYPE,
	type TtsrRule,
} from "./types.ts";
import { StreamWatcher } from "./watch.ts";

interface PendingRemediation {
	readonly resolution: DetectionResolution;
	readonly streamKind: "text" | "thinking" | "tool";
}

interface PendingRuleNudge {
	readonly rule: TtsrRule;
}

const INTERRUPT_KEYBINDING = "app.interrupt";

function isInterruptKey(data: string): boolean {
	try {
		return getKeybindings().matches(data, INTERRUPT_KEYBINDING);
	} catch {
		return false;
	}
}

function parseDisabledRules(raw: boolean | string | undefined): string[] {
	return typeof raw === "string" && raw.length > 0
		? raw
				.split(",")
				.map((name) => name.trim())
				.filter((name) => name.length > 0)
		: [];
}

export default function ttsrExtension(pi: ExtensionAPI): void {
	registerRuleActivationRenderer(pi);
	pi.registerFlag("ttsr-disabled", {
		type: "boolean",
		default: false,
		description: "Disable TTSR stream-rule detection.",
	});
	pi.registerFlag("ttsr-rules-disabled", {
		type: "string",
		default: "",
		description: "Comma-separated TTSR rule names to disable.",
	});

	let manager: TtsrManager | null = null;
	let watcher: StreamWatcher | null = null;
	let genState: GenerationDetectionState = createGenerationState();
	let generation = 0;
	let pendingRemediation: PendingRemediation | null = null;
	let pendingRuleNudge: PendingRuleNudge | null = null;
	let pendingNudge: TtsrNudgeMessage | null = null;
	let settlingAgentEnd: AgentEndEvent | null = null;
	let disabled = false;
	const repetitiveTurns = new RepetitiveTurnsLane();

	function cancelRemediation(): void {
		if (pendingRemediation !== null || pendingNudge !== null || pendingRuleNudge !== null) {
			markUserCancelled(genState);
			pendingRemediation = null;
			pendingRuleNudge = null;
			pendingNudge = null;
			repetitiveTurns.disarm();
		}
	}

	function resetGenerationState(): void {
		generation += 1;
		genState = createGenerationState();
		pendingRemediation = null;
		pendingRuleNudge = null;
		repetitiveTurns.resetTurn();
		watcher?.reset();
	}

	function recordInjection(
		owner: string,
		observed: readonly string[],
		retryMode: "nudge" | "provider-error",
		hit?: Pick<TtsrActivationDetails, "stream" | "reason" | "detail">,
	): void {
		appendRuleActivation(pi, {
			kind: "ttsr",
			owner,
			rules: observed,
			remediation: retryMode,
			...hit,
		});
	}

	let initialization: Promise<void> | null = null;

	function ensureInitialized(ctx: ExtensionContext): Promise<void> {
		initialization ??= initialize(ctx).catch((error: unknown) => {
			initialization = null;
			throw error;
		});
		return initialization;
	}

	async function initialize(ctx: ExtensionContext): Promise<void> {
		const [injectedRules, assistantTexts] = await Promise.all([
			ctx.sessionManager.reduceHistory(injectedTtsrRules),
			ctx.sessionManager.reduceHistory(persistedAssistantTexts),
		]);
		disabled = pi.getFlag("ttsr-disabled") === true;
		const disabledRules = parseDisabledRules(pi.getFlag("ttsr-rules-disabled"));
		repetitiveTurns.configure(new Set(disabledRules));
		const settings = { ...DEFAULT_TTSR_SETTINGS, enabled: !disabled, disabledRules };
		manager = new TtsrManager(settings, (pattern) => compileRuleCondition(pattern).regex);
		manager.restoreInjected(injectedRules);
		for (const rule of BUILTIN_TTSR_RULES) {
			manager.addRule(rule);
		}
		// A session whose grants omit "context.files" keeps the built-in rules and reads no rule file (senpi#7944).
		const grants = ctx.session?.grants;
		if (grants === undefined || grants.has("context.files")) {
			const discovered = discoverTtsrRulesSync(ctx.cwd, ctx.instructionScope?.homeDir, ctx.instructionScope);
			for (const rule of discovered.rules) {
				manager.addRule(rule);
			}
		}
		watcher = new StreamWatcher(manager, disabledRules);
		repetitiveTurns.restoreFromHistory(assistantTexts);
		if (ctx.mode === "tui") {
			try {
				ctx.ui.onTerminalInput((data) => {
					if (isInterruptKey(data)) cancelRemediation();
				});
			} catch {
				return;
			}
		}
	}

	function publicState(): TtsrPublicState {
		return {
			rules: manager?.getRules() ?? [],
			injectedRuleNames: manager?.getInjectedRuleNames() ?? [],
			disabled,
		};
	}

	registerTtsrCommands(pi, publicState);

	pi.on("session_start", async (_event, ctx) => {
		await ensureInitialized(ctx);
	});

	pi.on("session_abort", () => {
		cancelRemediation();
	});

	pi.on("input", () => {
		cancelRemediation();
	});

	pi.on("agent_end", (event) => {
		settlingAgentEnd = event;
		if (event.abortSource === "user") {
			cancelRemediation();
			return;
		}
		if (event.willRetry === true) resetGenerationState();
	});

	pi.on("turn_start", async (_event, ctx) => {
		await ensureInitialized(ctx);
		resetGenerationState();
	});

	pi.on("turn_end", () => {
		manager?.incrementMessageCount();
	});

	pi.on("message_update", async (event: MessageUpdateEvent, ctx) => {
		if (manager === null) await ensureInitialized(ctx);
		if (disabled || manager === null || watcher === null) return;
		const streamDelta = getTtsrStreamDelta(event);
		if (streamDelta === null) return;
		const { source, streamKey, delta, toolName } = streamDelta;
		const outcome = watcher.handleDelta(source, streamKey, delta, generation, toolName);
		if (outcome.resolution !== null && claimAbort(genState, outcome.resolution)) {
			pendingRemediation = { resolution: outcome.resolution, streamKind: source };
			ctx.abort("system");
			return;
		}
		// Explicit interrupting stream rules (e.g. fabricated-unavailable-tool-call) take precedence over
		// the generic cross-turn repetitive-turns heuristic when both match on the same delta (senpi#8255).
		const interrupting = outcome.ruleMatches.filter((rule) => rule.interruptMode === "always");
		const rule = interrupting[0];
		if (rule !== undefined && pendingRuleNudge === null && !genState.abortClaimed) {
			genState.abortClaimed = true;
			genState.abortOwner = "collapse-repetition";
			genState.selfAbortAt = Date.now();
			pendingRuleNudge = { rule };
			ctx.abort("system");
			return;
		}
		if (source === "text") {
			const canArm = pendingRuleNudge === null && !genState.abortClaimed;
			if (repetitiveTurns.observeTextDelta(delta, canArm) && !genState.abortClaimed) {
				genState.abortClaimed = true;
				genState.abortOwner = "collapse-repetition";
				genState.selfAbortAt = Date.now();
				ctx.abort("system");
				return;
			}
		}
	});

	pi.on("message_end", (event) => {
		// A completed message ends its stream: nothing it buffered can match a
		// later message's deltas, so drop the tail windows now instead of holding
		// them until the next turn_start reset.
		manager?.resetBuffers();
		if (genState.userCancelled) return undefined;
		if (event.message.role !== "assistant") return undefined;
		if (isSealedHookAnswer(event.message)) return undefined;
		const turnText = collectAssistantText(event.message);
		if (repetitiveTurns.armed) {
			repetitiveTurns.commitArmedTurn(turnText);
			manager?.markInjectedByNames([REPETITIVE_TURNS_RULE_NAME]);
			recordInjection(REPETITIVE_TURNS_RULE_NAME, [REPETITIVE_TURNS_RULE_NAME], "nudge");
			pendingNudge = buildNudgeMessage(REPETITIVE_TURNS_RULE_NAME, REPETITIVE_TURNS_RULE_CONTENT);
			return undefined;
		}
		if (pendingRuleNudge !== null) {
			const pending = pendingRuleNudge;
			pendingRuleNudge = null;
			manager?.markInjectedByNames([pending.rule.name]);
			recordInjection(pending.rule.name, [pending.rule.name], "nudge");
			pendingNudge = buildNudgeMessage(pending.rule.name, pending.rule.content);
			return undefined;
		}
		if (pendingRemediation !== null) {
			if (turnText !== null) repetitiveTurns.recordCompletedTurn(turnText);
			const pending = pendingRemediation;
			pendingRemediation = null;
			try {
				const outcome = buildStreamRemediation(pending, event.message);
				recordInjection(outcome.owner, outcome.observedRules, outcome.retryMode, {
					stream: pending.streamKind,
					reason: pending.resolution.match.reason,
					detail: pending.resolution.match.detail,
				});
				if (outcome.nudge !== null) {
					pendingNudge = outcome.nudge;
				}
				const merged = { ...event.message, ...outcome.replacement };
				return { message: merged };
			} catch (error) {
				pi.appendEntry("ttsr-remediation-error", {
					message: error instanceof Error ? error.message : String(error),
					at: Date.now(),
				});
				return undefined;
			}
		}
		if (turnText !== null) repetitiveTurns.recordCompletedTurn(turnText);
		return undefined;
	});

	pi.on("agent_settled", async (_event, ctx) => {
		if (pendingNudge === null || genState.userCancelled || settlingAgentEnd?.abortSource === "user") {
			pendingNudge = null;
			settlingAgentEnd = null;
			return;
		}
		const nudge = pendingNudge;
		pendingNudge = null;
		const [rule] = nudge.details.rules;
		if (rule !== undefined && (await ctx.sessionManager.reduceHistory(correctedRules)).has(rule)) {
			const logger = createSessionLogger(ctx.agentDir);
			pi.appendEntry(TTSR_LOOP_STOPPED_ENTRY_TYPE, { rules: nudge.details.rules, at: Date.now() });
			pi.events.emit(TTSR_LOOP_STOPPED_EVENT, { rules: nudge.details.rules });
			ctx.ui.notify(ttsrLoopStoppedNotice(rule), "warning");
			try {
				if (!(await ctx.sessionManager.reduceHistory(enginePauseHistory))) {
					pi.appendEntry("engine-paused", {
						reason: "repetition",
						rule,
						customType: TTSR_INJECTION_CUSTOM_TYPE,
						at: Date.now(),
					});
				}
			} catch (error) {
				logger.warn("engine_turn_record_write_failed", {
					kind: "engine-paused",
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		pi.sendMessage(nudge, { triggerTurn: true });
	});
}
