import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	withoutInitialSystemMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_SWITCH_MARKER_TYPE } from "../../src/core/model-switch-marker.ts";
import { createHarness, type Harness } from "./harness.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";
const codexUpstreamUnavailableMessage =
	"Error: upstream_unavailable: Codex upstream websocket send failed via proxy endpoint unknown: ConnectionClosedOK";

type EventTranscriptEntry =
	| { type: "message_start" | "message_end"; role: string }
	| { type: "message_update"; update: string }
	| { type: "agent_end"; willRetry: boolean }
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			type: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
	  }
	| { type: string };

function retryTranscript(events: Harness["events"]): EventTranscriptEntry[] {
	return events
		.filter((event) => event.type !== "session_lifecycle")
		.map((event) => {
			switch (event.type) {
				case "message_start":
				case "message_end":
					return { type: event.type, role: event.message.role };
				case "message_update":
					return { type: event.type, update: event.assistantMessageEvent.type };
				case "agent_end":
					return { type: event.type, willRetry: event.willRetry };
				case "auto_retry_start":
					return {
						type: event.type,
						attempt: event.attempt,
						maxAttempts: event.maxAttempts,
						// Jitter normalizes to the exponential floor for deterministic comparison.
						delayMs: Math.floor(event.delayMs),
						errorMessage: event.errorMessage,
					};
				case "auto_retry_end":
					return {
						type: event.type,
						success: event.success,
						attempt: event.attempt,
						...(event.finalError === undefined ? {} : { finalError: event.finalError }),
					};
				default:
					return { type: event.type };
			}
		});
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((next) => {
		resolve = next;
	});
	if (!resolve) throw new Error("Deferred resolver was not initialized");
	return { promise, resolve };
}

describe("retry fallback engine", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("blocks recovery when the fallback cannot admit the live context", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 100_000, maxTokens: 64 },
				{ id: "faux-2", contextWindow: 20_000, maxTokens: 64 },
			],
			settings: {
				compaction: { enabled: false },
				retry: { enabled: true, maxRetries: 0, fallbackChains: { [primary]: [fallback] } },
			},
		});
		harnesses.push(harness);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "long context ".repeat(8_000) }],
			timestamp: Date.now() - 1,
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "unauthorized" })]);

		await harness.session.prompt("recover");

		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
	});

	it("retries the same model within budget instead of switching to the chain", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("primary recovered"),
		]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.delayMs)).toSatisfy(
			(d: number[]) => d.length === 2 && d[0]! >= 1 && d[0]! < 1.25 && d[1]! >= 2 && d[1]! < 2.5,
		);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("switches to a configured fallback only after the same-model retry budget is spent", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("fallback answer"),
		]);

		await harness.session.prompt("hello");

		// 1,2,4 = same-model exponential backoff; the trailing 0 is the fallback switch.
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.delayMs)).toSatisfy(
			(d: number[]) =>
				d.length === 4 &&
				d[0]! >= 1 &&
				d[0]! < 1.25 &&
				d[1]! >= 2 &&
				d[1]! < 2.5 &&
				d[2]! >= 4 &&
				d[2]! < 5 &&
				d[3]! === 0,
		);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([
			{ from: primary, to: fallback, chainKey: primary, reason: "transient" },
		]);
		expect(harness.eventsOfType("retry_fallback_succeeded")).toMatchObject([{ model: fallback, chainKey: primary }]);
		expect(harness.faux.state.callCount).toBe(5);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([
			true,
			true,
			true,
			true,
			false,
		]);
	});

	it("switches on the first transient error when no same-model retry budget exists", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 0,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("fallback answer"),
		]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("auto_retry_start").map((event) => event.delayMs)).toEqual([0]);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([
			{ from: primary, to: fallback, chainKey: primary, reason: "transient" },
		]);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("spends a fresh retry budget on every rung of a fully failing chain", async () => {
		const maxRetries = 2;
		const chain = [fallback, "faux/faux-3"];
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-3" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries,
					baseDelayMs: 1,
					fallbackChains: { [primary]: chain },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses(
			Array.from({ length: 12 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			),
		);

		await harness.session.prompt("hello");

		// One leading primary call, then maxRetries same-model attempts per rung.
		expect(harness.faux.state.callCount).toBe(1 + (chain.length + 1) * maxRetries);
		expect(harness.eventsOfType("retry_fallback_applied").map((event) => event.to)).toEqual(chain);
		expect(harness.eventsOfType("retry_fallback_exhausted").map((event) => event.chainKey)).toEqual([primary]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([false]);
	});

	// The tests below are about candidate selection, prompt/tool rebuild, compaction,
	// request shape and cancellation - not switch timing. They pin `maxRetries: 0` so the
	// chain still engages on the first transient error; the budget-exhaustion timing
	// itself is covered by the tests above.
	it("rebuilds model-scoped prompt and tools through an explicit fallback model_select", async () => {
		const primaryPrivilegedTool: AgentTool = {
			name: "primary_privileged",
			label: "Primary Privileged",
			description: "Must never remain active after a fallback switch.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "primary" }], details: {} }),
		};
		const fallbackPresetTool: AgentTool = {
			name: "fallback_preset",
			label: "Fallback Preset",
			description: "Only available through the fallback model preset.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "fallback" }], details: {} }),
		};
		const modelSelectSources: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			tools: [primaryPrivilegedTool, fallbackPresetTool],
			initialActiveToolNames: ["primary_privileged"],
			settings: {
				retry: { enabled: true, maxRetries: 0, baseDelayMs: 1, fallbackChains: { [primary]: [fallback] } },
			},
			extensionFactories: [
				(pi) => {
					pi.on("model_select", (event) => {
						modelSelectSources.push(`${event.previousModel?.id ?? "none"}->${event.model.id}:${event.source}`);
						if (event.model.id !== "faux-2") return undefined;
						pi.setActiveTools(["fallback_preset"]);
						return { systemPrompt: "fallback preset system prompt", systemPromptName: "fallback-preset" };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first")]);
		await harness.session.prompt("first turn");

		let stateBeforeFailedAssistant: typeof harness.session.state.messages | undefined;
		let fallbackRequestMessages: unknown;
		let stateAtFallbackRequest: typeof harness.session.state.messages | undefined;
		let fallbackRequestSystemPrompt: string | undefined;
		let fallbackRequestToolNames: string[] | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start")
				stateBeforeFailedAssistant = structuredClone(harness.session.state.messages);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			(context) => {
				// The provider-boundary system head (A2 C-AG-3) carries the prompt and tools asserted below.
				fallbackRequestMessages = structuredClone(withoutInitialSystemMessage(context.messages));
				stateAtFallbackRequest = structuredClone(harness.session.state.messages);
				fallbackRequestSystemPrompt = getCurrentSystemPrompt(context.messages);
				fallbackRequestToolNames = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage("recovered");
			},
		]);

		await harness.session.prompt("second turn");

		if (!stateBeforeFailedAssistant) throw new Error("Missing pre-error fallback snapshot");
		// The fallback request is the pre-error context plus the switch note the model reads (omo#13243).
		expect(stateAtFallbackRequest).toEqual([
			...stateBeforeFailedAssistant.slice(0, -1),
			expect.objectContaining({ role: "custom", customType: MODEL_SWITCH_MARKER_TYPE }),
		]);
		expect(fallbackRequestMessages).toEqual([
			...stateBeforeFailedAssistant.slice(0, -1),
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: expect.stringContaining(`moved this session to ${fallback}`) }],
			}),
		]);
		expect(modelSelectSources).toEqual(["faux-1->faux-2:fallback"]);
		expect(fallbackRequestSystemPrompt).toBe("fallback preset system prompt");
		expect(fallbackRequestToolNames).toEqual(["fallback_preset"]);
		expect(harness.session.systemPrompt).toBe("fallback preset system prompt");
		expect(harness.session.getActiveToolNames()).toEqual(["fallback_preset"]);
		expect(harness.session.getActiveToolNames()).not.toContain("primary_privileged");
	});

	it("invalidates an in-flight compaction when retry fallback changes the model", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: { enabled: true, maxRetries: 0, baseDelayMs: 1, fallbackChains: { [primary]: [fallback] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("seed")]);
		await harness.session.prompt("seed fallback compaction state");
		const firstEntry = (await harness.sessionManager.getEntries())[0];
		if (!firstEntry) throw new Error("Expected a persisted seed entry");
		let markPrimaryStarted = () => {};
		const primaryStarted = new Promise<void>((resolve) => {
			markPrimaryStarted = resolve;
		});
		let releasePrimaryError = () => {};
		const primaryErrorReleased = new Promise<void>((resolve) => {
			releasePrimaryError = resolve;
		});
		const beginFeedback = Reflect.get(harness.session, "_beginExtensionCompactionFeedback");
		if (typeof beginFeedback !== "function") throw new Error("Expected extension compaction feedback lifecycle");
		let signal: AbortSignal | undefined;
		let oldApply: Promise<unknown> | undefined;
		harness.session.subscribe((event) => {
			if (event.type !== "auto_retry_start" || event.delayMs !== 0) return;
			if (!signal) throw new Error("Expected extension compaction feedback signal");
			oldApply = harness.session.applyCompaction(
				{ summary: "must not apply after fallback selection", firstKeptEntryId: firstEntry.id, tokensBefore: 42 },
				{ reason: "extension", signal },
			);
		});
		harness.setResponses([
			async () => {
				markPrimaryStarted();
				await primaryErrorReleased;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
			},
			fauxAssistantMessage("fallback answer"),
		]);

		const promptPromise = harness.session.prompt("trigger fallback while compaction is pending");
		await primaryStarted;
		signal = beginFeedback.call(harness.session, "extension") as AbortSignal;
		releasePrimaryError();
		await promptPromise;

		if (!oldApply) throw new Error("Expected fallback retry to attempt the stale apply");
		await expect(oldApply).resolves.toEqual({ applied: false, reason: "stale" });
		expect(signal.aborted).toBe(true);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
	});

	it.each([
		["rejects", true],
		["accepts", false],
	])(
		"revalidates the smaller fallback context window immediately before a retry (%s second compaction)",
		async (_label, rejectSecondCompaction) => {
			let compactionCount = 0;
			let releasePrimaryError: (() => void) | undefined;
			const primaryErrorReady = new Promise<void>((resolve) => {
				releasePrimaryError = resolve;
			});
			let primaryProviderStarted: (() => void) | undefined;
			const primaryStarted = new Promise<void>((resolve) => {
				primaryProviderStarted = resolve;
			});
			const fallbackCompactionEndsAtCall: number[] = [];
			const harness = await createHarness({
				models: [
					{ id: "faux-1", contextWindow: 30_000, maxTokens: 64 },
					{ id: "faux-2", contextWindow: 25_000, maxTokens: 64 },
				],
				settings: {
					compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
					retry: { enabled: true, maxRetries: 0, baseDelayMs: 1, fallbackChains: { [primary]: [fallback] } },
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							compactionCount++;
							if (compactionCount === 2 && rejectSecondCompaction) {
								return {
									cancel: true,
									rejectionCause: "cancelled-by-extension" as const,
									reason: "fallback window requires a rejected second compaction",
								};
							}
							return {
								compaction: {
									summary: compactionCount === 1 ? "p".repeat(480) : "fallback summary",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const primaryModel = harness.getModel("faux-1");
			if (!primaryModel) throw new Error("Expected primary fallback model");
			const historyTimestamp = Date.now() - 1_000;
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "history before retry fallback" }],
				timestamp: historyTimestamp,
			});
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage("history response", { timestamp: historyTimestamp + 1 }),
				api: primaryModel.api,
				provider: primaryModel.provider,
				model: primaryModel.id,
				usage: {
					input: 900,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 900,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
			harness.setResponses([
				async (_context, _options, _state, model) => {
					if (model.id === "faux-1") {
						primaryProviderStarted?.();
						await primaryErrorReady;
						return fauxAssistantMessage("context ".repeat(900), {
							stopReason: "error",
							errorMessage: "overloaded_error",
						});
					}
					fallbackCompactionEndsAtCall.push(
						harness.eventsOfType("compaction_end").filter((event) => event.accepted === true).length,
					);
					return fauxAssistantMessage("fallback answer");
				},
				(_context, _options, _state, model) => {
					fallbackCompactionEndsAtCall.push(
						harness.eventsOfType("compaction_end").filter((event) => event.accepted === true).length,
					);
					expect(model.id).toBe("faux-2");
					return fauxAssistantMessage("fallback answer");
				},
				fauxAssistantMessage("queued continuation answer"),
			]);

			const prompt = harness.session.prompt("trigger fallback window revalidation");
			await primaryStarted;
			if (rejectSecondCompaction) {
				await harness.session.followUp("queued until fallback context is safe");
			}
			releasePrimaryError?.();
			await prompt;

			expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ from: primary, to: fallback }]);
			expect(fallbackCompactionEndsAtCall).toEqual([0]);
			expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
			expect(harness.eventsOfType("compaction_end").filter((event) => event.accepted === true)).toHaveLength(0);
		},
	);

	it("owns a provider-confirmed fallback retry overflow despite the post-retry compaction skip", async () => {
		// Composition: a retryable primary error selects the smaller fallback window,
		// the required fallback-window compaction succeeds (arming
		// _skipNextPostRetryCompactionCheck), and the fallback retry itself then
		// returns provider-confirmed overflow. The skip flag may still suppress a
		// threshold-only stale-usage check, but it must never suppress overflow
		// ownership: the overflow needs its own required compaction (rejected here,
		// so recovery fails closed) while queued steer/follow-up messages are
		// retained instead of draining into the provider.
		let compactionRequests = 0;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 30_000, maxTokens: 64 },
				{ id: "faux-2", contextWindow: 25_000, maxTokens: 64 },
			],
			settings: {
				compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				retry: {
					maxRetries: 0,
					enabled: true,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
					fallbackRevertPolicy: "never",
				},
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						compactionRequests++;
						if (compactionRequests > 2) {
							return {
								cancel: true,
								rejectionCause: "cancelled-by-extension" as const,
								reason: "fallback overflow recovery rejected",
							};
						}
						return {
							compaction: {
								summary: compactionRequests === 1 ? "p".repeat(480) : "fallback summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const primaryModel = harness.getModel("faux-1");
		if (!primaryModel) throw new Error("Expected primary fallback model");
		const historyTimestamp = Date.now() - 1_000;
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "history before retry fallback" }],
			timestamp: historyTimestamp,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("history response", { timestamp: historyTimestamp + 1 }),
			api: primaryModel.api,
			provider: primaryModel.provider,
			model: primaryModel.id,
			usage: {
				input: 900,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 900,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;

		const fallbackStarted = createDeferred();
		const releaseFallback = createDeferred();
		harness.setResponses([
			async (_context, _options, _state, model) => {
				expect(model.id).toBe("faux-1");
				return fauxAssistantMessage("context ".repeat(900), {
					stopReason: "error",
					errorMessage: "overloaded_error",
				});
			},
			async (_context, _options, _state, model) => {
				expect(model.id).toBe("faux-2");
				fallbackStarted.resolve();
				await releaseFallback.promise;
				// Provider-confirmed overflow from the fallback model itself.
				return fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "context_length_exceeded",
				});
			},
			fauxAssistantMessage("must not reach provider"),
			fauxAssistantMessage("must not reach provider either"),
		]);

		const prompt = harness.session.prompt("trigger fallback overflow ownership");
		await fallbackStarted.promise;
		await harness.session.prompt("retain fallback steer", { streamingBehavior: "steer" });
		await harness.session.followUp("retain fallback follow-up");
		releaseFallback.resolve();
		// The follow-up fix owns whether the already-completed prompt itself
		// rejects; the fail-closed admission contract below is what this RED pins.
		await prompt.then(
			() => undefined,
			() => undefined,
		);
		await harness.session.waitForSettledSessionWork();

		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ from: primary, to: fallback }]);
		// The required fallback-window compaction succeeded before the retry,
		// which is what arms the post-retry skip flag under test.
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({ reason: "overflow", accepted: true }),
		);
		// RED: the skip flag must not suppress overflow ownership of the fallback
		// retry response, so a second required compaction runs and fails closed.
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({
				reason: "overflow",
				accepted: true,
			}),
		);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(harness.faux.state.callCount).toBe(4);

		await harness.session.prompt("later normal admission");
		expect(harness.faux.state.callCount).toBe(5);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
	});

	it("submits a complete fallback request rather than reusing primary continuation state", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					maxRetries: 0,
					enabled: true,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "overloaded_error",
			}),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("full fallback request");

		const fallbackRequest = harness.faux.getCallLog()[1];
		if (!fallbackRequest) throw new Error("Missing fallback provider request");
		expect(fallbackRequest.modelId).toBe("faux-2");
		expect(fallbackRequest.context.messages).toEqual([
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: "full fallback request" }],
			}),
			// The switch note the fallback model reads (omo#13243).
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: expect.stringContaining(`${primary} failed`) }],
			}),
		]);
		expect(fallbackRequest.context.messages).toHaveLength(2);
		expect(fallbackRequest.options).not.toHaveProperty("previous_response_id");
	});

	it("cancels a configured fallback retry before it can continue", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					maxRetries: 0,
					enabled: true,
					baseDelayMs: 100,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "overloaded_error",
			}),
			fauxAssistantMessage("zombie fallback response"),
		]);
		let abortPromise: Promise<void> | undefined;
		const sawFallbackRetry = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start" && event.delayMs === 0) {
					unsubscribe();
					abortPromise = harness.session.abort();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("abort fallback retry");
		await sawFallbackRetry;
		if (!abortPromise) throw new Error("Fallback retry did not trigger abort");
		await abortPromise;
		await promptPromise;

		expect(harness.session.isIdle).toBe(true);
		expect(harness.session.isRetrying).toBe(false);
		expect(harness.session.retryAttempt).toBe(0);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);
	});

	it("keeps the byte-for-byte no-chain retry event contract", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: codexUpstreamUnavailableMessage,
			}),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(retryTranscript(harness.events)).toEqual([
			{ type: "agent_start" },
			{ type: "turn_start" },
			{ type: "message_start", role: "user" },
			{ type: "message_end", role: "user" },
			{ type: "message_start", role: "assistant" },
			{ type: "message_update", update: "text_start" },
			{ type: "message_update", update: "text_delta" },
			{ type: "message_update", update: "text_end" },
			{ type: "message_end", role: "assistant" },
			{ type: "turn_end" },
			{ type: "agent_end", willRetry: true },
			{
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 5,
				delayMs: 1,
				errorMessage: codexUpstreamUnavailableMessage,
			},
			{ type: "agent_start" },
			{ type: "turn_start" },
			{ type: "message_start", role: "assistant" },
			{ type: "message_update", update: "text_start" },
			{ type: "message_update", update: "text_delta" },
			{ type: "message_update", update: "text_end" },
			{ type: "message_end", role: "assistant" },
			{ type: "auto_retry_end", success: true, attempt: 1 },
			{ type: "turn_end" },
			{ type: "agent_end", willRetry: false },
			{ type: "agent_settled" },
			{ type: "agent_idle" },
		]);
	});

	it("settles through the existing failure path when no fallback can be selected", async () => {
		const harness = await createHarness({
			settings: {
				retry: {
					enabled: true,
					maxRetries: 1,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "overloaded_error",
			}),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "overloaded_error",
			}),
		]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([false]);
	});
});
