import {
	type Api,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageDiagnostic,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { LONG_CONTEXT_FALLBACK_DIAGNOSTIC, LONG_CONTEXT_FALLBACK_NOTICE } from "../../../provider-notices.ts";
import { getSessionClaudeAccountPin } from "./account-command.ts";
import { accountLabel } from "./account-context.ts";
import { queryWithAuthLane } from "./auth-lane.ts";
import { coldSeedCalibration, fixedOverheadOverflow, markColdSeedOverflow } from "./cold-seed-budget.ts";
import {
	buildColdSeedFrames,
	type ColdSeedFrames,
	framesApply,
	seedSessionStore,
	withFlatFallbackOnce,
} from "./cold-seed-frames.ts";
import { CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW } from "./context-window.ts";
import { buildCustomToolServers } from "./custom-tools.ts";
import { resolveQuerySettingsEnv } from "./claude-settings-env.ts";
import { sdkAssistantFailure, sdkResultFailure, sdkResultFailureUsage } from "./errors.ts";
import { type ClaudeCodeRun, defaultExecutableDeps, resolveClaudeCodeRun } from "./executable.ts";
import { loadHistoryTranscript } from "./history-transcript.lazy.ts";
import { estimateLongContextFallbackTokens } from "./long-context-budget.ts";
import { buildAnthropicSubscriptionQueryOptions } from "./options.ts";
import { buildDeferredPromptStream, buildPromptBlocks } from "./prompt-bridge.ts";
import { type PromptCacheTtl, pinOneShotPromptCacheTtl } from "./prompt-cache-ttl.ts";
import { dedupeUltraworkBlocks } from "./prompt-directive-dedupe.ts";
import { refusalError, sdkRefusalOf } from "./refusal.ts";
import { getSdkBoundary, loadClaudeAgentSdk, type SDKMessage, type SdkQueryHandle } from "./sdk-boundary.ts";
import { createSessionUuid } from "./session-registry.ts";
import { type ContinuityObservation, emitContinuityObservation } from "./session-observability.ts";
import { forgetBinding, getBinding } from "./session-reattach.ts";
import { closeSession, getSession } from "./session-registry.ts";
import { anthropicSubscriptionDiagnostic } from "./provider-diagnostic.ts";
import { requireAnthropicSubscriptionCwd } from "./session-cwd.ts";
import { residentSessionMessages } from "./session-stream.ts";
import {
	loadAnthropicSubscriptionProviderSettingsFromDisk,
	resolveColdSeedReplay,
	resolveCompactionOwner,
	resumeModeSource,
} from "./settings.ts";
import { applyStreamEvent, createSdkResponseTracker } from "./stream-events.ts";
import { ClaudeSignInRequiredError } from "./sign-in-again.ts";
import { withAuthGuidance } from "./stream-guidance.ts";
import { emptyOutput, errorMessage, mapStopReason, type StreamBlock, updateUsage } from "./stream-protocol.ts";
import { toolWatch } from "./tool-watch.ts";
import { resolveSdkTools } from "./tools.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";

export const NATIVE_COMPACTION_WHILE_SENPI_OWNS =
	'Claude Code compacted this session natively although senpi owns compaction on this lane (compactionOwner: "senpi"); the turn was stopped so only one side compacts. Run /compact, or set anthropicSubscriptionProvider.compactionOwner to "sdk" to let Claude Code compact.';

export function streamAnthropicSubscription(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
	recheckedAccounts?: Set<string>,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const output = emptyOutput(model);
		const blocks: StreamBlock[] = [];
		const responses = createSdkResponseTracker();
		let sdkQuery: SdkQueryHandle | undefined;
		let closed = false;
		let wasAborted = false;
		let started = false;
		let sawStreamEvent = false;
		const onAttemptStart = (): void => {
			delete output.responseId;
			output.usage = emptyOutput(model).usage;
			sawStreamEvent = false;
		};
		const closeQuery = (): void => {
			if (closed || !sdkQuery) return;
			closed = true;
			sdkQuery.close();
		};
		const requestAbort = (): void => {
			if (!sdkQuery) return;
			void sdkQuery
				.interrupt()
				.catch(() => {})
				.finally(closeQuery);
		};
		const onAbort = (): void => {
			wasAborted = true;
			requestAbort();
		};
		if (options?.signal?.aborted) onAbort();
		else options?.signal?.addEventListener("abort", onAbort, { once: true });
		let claudeCodeRun: ClaudeCodeRun | undefined;
		let coldSeedAttempt = false;
		let coldSeedEstimate: number | undefined;
		let nativeCompactionStopped = false;

		try {
			const cwd = requireAnthropicSubscriptionCwd(options?.cwd);
			// Resident before the synchronous SDK member below (getSdkBoundary().query)
			// reads it - see sdk-boundary.lazy.ts.
			await loadClaudeAgentSdk();
			const resolvedTools = resolveSdkTools(context);
			const affinityKey = options?.affinitySessionId ?? options?.sessionId;
			const sessionKey = options?.sessionId ? toolWatch.sessionKey(options.sessionId) : undefined;
			if (sessionKey) toolWatch.reconcileWithContext(sessionKey, context);
			const toolWatchNote = toolWatch.buildPromptNote(sessionKey, context, resolvedTools.customToolNameToSdk);
			const projectTrusted = projectTrustFor({ sessionId: options?.sessionId, cwd });
			const providerSettings = loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted);
			// The effective `env` block of the settings files this stream's queries load (senpi#2988 item 4): a
			// lifetime set there is what Claude Code will actually use, so the pin must see it. Resolved once per
			// stream; the pin only receives it for attempts whose settingSources are non-empty.
			const settingsEnv = await resolveQuerySettingsEnv(cwd, providerSettings, projectTrusted);
			const senpiOwnsCompaction = resolveCompactionOwner(providerSettings) === "senpi";
			const toolLessRequest = options?.toolChoice === "none";
			const mcpServers = toolLessRequest ? undefined : await buildCustomToolServers(resolvedTools.customTools);
			claudeCodeRun = resolveClaudeCodeRun(defaultExecutableDeps());
			const executable = claudeCodeRun.executable;
			let oneShotCacheTtl: PromptCacheTtl | undefined;
			const coldSeedReplay = resolveColdSeedReplay(providerSettings);
			// One-shot native-frame seed (senpi#1977), rebuilt per attempt for the lane it resolved; cleared by the fallback.
			let oneShotFrames: ColdSeedFrames | undefined;
			let oneShotFramesEnabled = true;
			const buildOptions = (authLane: Parameters<typeof buildAnthropicSubscriptionQueryOptions>[0]["authLane"]) => {
				const queryOptions = buildAnthropicSubscriptionQueryOptions({
					model,
					context,
					streamOptions: options,
					cwd,
					providerSettings,
					authLane,
					tools: resolvedTools.sdkTools,
					pathToClaudeCodeExecutable: executable,
					sessionId: options?.sessionId,
					onGuidance: (text) => {
						output.diagnostics = [
							...(output.diagnostics ?? []),
							createAssistantMessageDiagnostic("claude_sdk_oauth_deprecation", text),
						];
					},
				});
				if (mcpServers) queryOptions.mcpServers = mcpServers;
				// The one-shot prompt is built after this, for the lane this attempt resolved (senpi#2982). A resident
				// lane that may seed native frames pins the same lifetime, so the seed's breakpoint matches every
				// process that later resumes it.
				if (!useResidentSession || coldSeedReplay === "frames") {
					const ttl = pinOneShotPromptCacheTtl(
						queryOptions,
						authLane ?? providerSettings.tokenInjection ?? "ambient",
						{ ...process.env, ...options?.env },
						// Only the settings files this attempt loads can set its lifetime: managed lanes load
						// none, so nothing is passed there (senpi#2988).
						queryOptions.settingSources !== undefined && queryOptions.settingSources.length > 0
							? settingsEnv
							: undefined,
					);
					if (!useResidentSession) oneShotCacheTtl = ttl;
				}
				oneShotFrames =
					!useResidentSession && oneShotFramesEnabled && historyTranscript
						? buildColdSeedFrames(historyTranscript, context, {
								sdkSessionId: createSessionUuid(),
								cwd,
								model,
								customToolNameToSdk: resolvedTools.customToolNameToSdk,
								...(toolWatchNote === undefined ? {} : { toolWatchNote }),
								...(oneShotCacheTtl === undefined ? {} : { cacheTtl: oneShotCacheTtl }),
							})
						: undefined;
				if (oneShotFrames) {
					queryOptions.resume = oneShotFrames.sdkSessionId;
					queryOptions.sessionStore = seedSessionStore(oneShotFrames);
				}
				return queryOptions;
			};
			const recordContinuity = (observation: ContinuityObservation): void => {
				// Not a failure: carry the observation as details only, with no synthesized error.
				output.diagnostics = [
					...(output.diagnostics ?? []),
					{
						type: "claude_sdk_oauth_session_continuity",
						timestamp: Date.now(),
						details: { ...observation },
					},
				];
			};
			// The request keeps its model; only its window fell back, and the turn says so (senpi#4065).
			const recordLongContextFallback = (): void => {
				output.diagnostics = [
					...(output.diagnostics ?? []),
					{
						type: LONG_CONTEXT_FALLBACK_DIAGNOSTIC,
						timestamp: Date.now(),
						details: {
							contextWindow: CLAUDE_CODE_DEFAULT_CONTEXT_WINDOW,
							message: LONG_CONTEXT_FALLBACK_NOTICE,
						},
					},
				];
			};
			const useResidentSession =
				options?.streamKind === "main" && providerSettings.resumeMode !== "off" && options.sessionId !== undefined;
			const contextTokens = () =>
				estimateLongContextFallbackTokens(
					context,
					buildPromptBlocks(context, resolvedTools.customToolNameToSdk, toolWatchNote),
					options?.sessionId,
				);
			const outputReserveTokens = options?.maxTokens;
			const historyTranscript =
				!useResidentSession && coldSeedReplay === "frames" && framesApply(context)
					? await loadHistoryTranscript()
					: undefined;
			const onFramesSeedRejected = (error: unknown): void => {
				output.diagnostics = [
					...(output.diagnostics ?? []),
					createAssistantMessageDiagnostic("claude_sdk_oauth_frames_seed_rejected", error),
				];
			};
			const oneShotMessages = (): AsyncIterable<SDKMessage> =>
				queryWithAuthLane({
					prompt: buildDeferredPromptStream(
						() =>
							oneShotFrames?.prompt ??
							dedupeUltraworkBlocks(
								buildPromptBlocks(
									context,
									resolvedTools.customToolNameToSdk,
									toolWatchNote,
									oneShotCacheTtl === undefined ? {} : { cacheBreakpoint: oneShotCacheTtl },
								),
							).blocks,
					),
					query: getSdkBoundary().query,
					onAttemptStart,
					providerSettings,
					env: options?.env,
					recheckedAccounts,
					signal: options?.signal,
					sessionId: affinityKey,
					model: model.id,
					pinnedAccount: getSessionClaudeAccountPin(options?.sessionId),
					// This branch serves non-main requests (summary/compact and every other non-main request) as well as
					// main turns with no resident session (resumeMode "off" or no session id): prefer the live session's
					// account, or a restored binding's, exactly like the resident path does (senpi#2987).
					...(options?.sessionId === undefined
						? {}
						: {
								preferredAccount:
									getSession(options.sessionId)?.accountName ?? getBinding(options.sessionId)?.accountName,
							}),
					onQuery: (query) => {
						sdkQuery = query;
						if (wasAborted) requestAbort();
					},
					buildOptions,
					onLongContextFallback: recordLongContextFallback,
					contextTokens,
					outputReserveTokens,
				});
			if (options?.streamKind === "main" && !useResidentSession) {
				// Settings are read per turn, so this is the first admission to see a reload or edit that turned
				// the lane off: close the resident process it left now, not at the idle reaper (senpi#5580).
				if (providerSettings.resumeMode === "off" && options.sessionId !== undefined) {
					closeSession(options.sessionId, "resume_mode_off");
				}
				// The reason must reflect the ACTUAL cause: resume mode "off"
				// disables the lane by setting, while any other mode simply has no
				// resident session to reuse yet.
				emitContinuityObservation(
					{
						kind: "disabled",
						reason: providerSettings.resumeMode === "off" ? "resume_mode_off" : "registry_miss",
						...(providerSettings.resumeMode === "off"
							? { settingSource: resumeModeSource(providerSettings) }
							: {}),
					},
					options.sessionId,
					recordContinuity,
				);
			}
			const fixedOverflow = fixedOverheadOverflow(model, context, coldSeedCalibration(options?.sessionId));
			if (fixedOverflow) throw fixedOverflow;
			const messages = useResidentSession
				? residentSessionMessages({
						model,
						context,
						streamOptions: options,
						recheckedAccounts,
						providerSettings,
						pinnedAccount: getSessionClaudeAccountPin(options.sessionId),
						buildOptions,
						customToolNameToSdk: resolvedTools.customToolNameToSdk,
						toolWatchNote,
						onContinuityDecision: recordContinuity,
						onLongContextFallback: recordLongContextFallback,
						contextTokens,
						outputReserveTokens,
						onAttemptStart,
						onDispatchShape: (coldSeed, estimatedTokens) => {
							coldSeedAttempt = coldSeed;
							coldSeedEstimate = estimatedTokens;
						},
						onFramesSeedRejected,
						onResumeFallback: (error) => {
							output.diagnostics = [
								...(output.diagnostics ?? []),
								createAssistantMessageDiagnostic("claude_sdk_oauth_resume_fallback", error),
							];
						},
					})
				: withFlatFallbackOnce(
						oneShotMessages(),
						() => oneShotFrames !== undefined,
						(rejection) => {
							onFramesSeedRejected(rejection);
							oneShotFramesEnabled = false;
							return oneShotMessages();
						},
					);

			for await (const message of messages) {
				const refusal = refusalError(message);
				if (refusal) throw refusal;
				const failure =
					message.type === "assistant"
						? sdkAssistantFailure(message)
						: message.type === "result"
							? sdkResultFailure(message)
							: undefined;
				if (failure) throw failure;
				if (!started) {
					stream.push({ type: "start", partial: output });
					started = true;
				}
				if (message.type === "stream_event") {
					sawStreamEvent = true;
					applyStreamEvent(
						{ model, output, blocks, stream, customToolNameToPi: resolvedTools.customToolNameToPi, responses },
						message.event,
					);
				} else if (message.type === "assistant") {
					// Same first-id-wins turn identity as applyStreamEvent's message_start (oh-my-openagent#10547).
					output.responseId ??= message.message.id || undefined;
					// SDK assistant snapshots have placeholder output counts. Never replace streamed usage with them.
					if (!sawStreamEvent && message.message.usage) {
						updateUsage(model, output, message.message.usage, "request-start");
					}
				} else if (message.type === "system" && message.subtype === "compact_boundary") {
					// The query was started with native auto-compact off: a boundary here means Claude
					// Code compacted anyway. Fail the turn loudly instead of letting a second owner
					// rewrite the transcript behind senpi's compaction.
					if (senpiOwnsCompaction) {
						nativeCompactionStopped = true;
						throw new Error(NATIVE_COMPACTION_WHILE_SENPI_OWNS);
					}
					// Native compactions must reach the ledger: attach the boundary as a
					// diagnostic so the lane-policy collector can build a ledger entry
					// instead of the boundary being discarded in the stream.
					output.diagnostics = [
						...(output.diagnostics ?? []),
						{
							type: "claude_sdk_oauth_compact_boundary",
							timestamp: Date.now(),
							details: {
								boundary: {
									trigger: message.compact_metadata?.trigger ?? "unknown",
									preTokens: message.compact_metadata?.pre_tokens ?? 0,
									postTokens: message.compact_metadata?.post_tokens ?? 0,
									lineageId: message.session_id ?? "",
									observedAt: Date.now(),
								},
							},
						},
					];
				} else if (message.type === "result" && message.subtype === "success") {
					// Both fields are optional on the wire, so only adopt them when present.
					// A terminal result must never downgrade a toolUse turn that the stream
					// already established, or the agent loop would stop instead of running
					// the tool call sitting in `output.content`.
					if (message.usage) updateUsage(model, output, message.usage, "query");
					if (message.stop_reason != null && output.stopReason !== "toolUse") {
						output.stopReason = mapStopReason(message.stop_reason);
					}
					if (!sawStreamEvent) output.content.push({ type: "text", text: message.result });
				}
			}

			if (wasAborted || options?.signal?.aborted) {
				output.stopReason = "aborted";
				output.errorMessage = "Operation aborted";
				stream.push({ type: "error", reason: "aborted", error: output });
			} else {
				stream.push({
					type: "done",
					reason: output.stopReason === "toolUse" ? "toolUse" : output.stopReason === "length" ? "length" : "stop",
					message: output,
				});
			}
		} catch (error) {
			// no-excuse-ok: catch
			// Provider boundary converts every thrown SDK value into the stream error contract.
			// Unwinding the stopped attempt kept a retry checkpoint on the Claude Code session that
			// just compacted natively. Drop it, so the next turn rebuilds the resident session from
			// senpi's own history instead of resuming that rewritten transcript.
			if (nativeCompactionStopped && options?.sessionId) forgetBinding(options.sessionId);
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			// A failed result still bills its tokens; managed and resident lanes
			// throw before the result reaches this loop, so account for it here.
			const billed = sdkResultFailureUsage(error);
			if (billed) updateUsage(model, output, billed, "query");
			output.errorMessage = withAuthGuidance(error, errorMessage(error), claudeCodeRun);
			// A policy refusal keeps its type, so the session ends the turn instead of walking the fallback chain (senpi#7989).
			const refusal = output.stopReason === "error" ? sdkRefusalOf(error) : undefined;
			if (refusal) output.stopDetails = { type: "refusal", explanation: refusal.message };
			if (output.stopReason === "error" && error instanceof ClaudeSignInRequiredError) {
				output.errorCause = { type: "sign_in_required", accountNames: error.accountNames.map(accountLabel) };
			}
			const diagnostic = output.stopReason === "error" ? anthropicSubscriptionDiagnostic(error) : undefined;
			if (diagnostic !== undefined) output.providerDiagnostic = diagnostic;
			markColdSeedOverflow(output, model, coldSeedAttempt, coldSeedEstimate, options?.sessionId);
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			options?.signal?.removeEventListener("abort", onAbort);
			closeQuery();
			stream.end();
		}
	})();
	return stream;
}
