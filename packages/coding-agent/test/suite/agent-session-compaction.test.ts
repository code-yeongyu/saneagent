import type { AgentMessage, PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type SimpleStreamOptions,
	type TranscriptContext,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateContextTokens, estimateTokens, generateSummary } from "../../src/core/compaction/index.ts";
import { formatCompactionFailure } from "../../src/core/compaction-failure-text.ts";
import type { ExtensionAPI } from "../../src/core/extensions/index.ts";
import { createHarness, getUserTexts, type Harness } from "./harness.ts";
import { createHarnessWithMinimalRequestPrefix } from "./minimal-request-prefix.ts";

type SessionWithCompactionInternals = {
	_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
};

type CheckCompaction = (
	assistantMessage: AssistantMessage,
	skipAbortedCheck?: boolean,
	requestReason?: "pre_prompt",
) => Promise<void>;
type RunAutoCompaction = (reason: "overflow" | "threshold", willRetry: boolean) => Promise<void>;
interface BlockingBeforeCompactExtension {
	extension: (pi: ExtensionAPI) => void;
	releaseCancel(): void;
	started: Promise<AbortSignal>;
}

function getCheckCompaction(session: Harness["session"]): CheckCompaction {
	const value = Reflect.get(session, "_checkCompaction");
	if (typeof value !== "function") {
		throw new Error("AgentSession._checkCompaction is not available for characterization tests");
	}
	return value;
}

function getRunAutoCompaction(session: Harness["session"]): RunAutoCompaction {
	const value = Reflect.get(session, "_runAutoCompaction");
	if (typeof value !== "function") {
		throw new Error("AgentSession._runAutoCompaction is not available for characterization tests");
	}
	return value;
}

async function checkCompaction(
	session: Harness["session"],
	assistantMessage: AssistantMessage,
	skipAbortedCheck?: boolean,
	requestReason?: "pre_prompt",
): Promise<void> {
	await getCheckCompaction(session).call(session, assistantMessage, skipAbortedCheck, requestReason);
}

async function runAutoCompaction(
	session: Harness["session"],
	reason: "overflow" | "threshold",
	willRetry: boolean,
): Promise<void> {
	await getRunAutoCompaction(session).call(session, reason, willRetry);
}

function stubRunAutoCompaction(session: Harness["session"]) {
	const stub = vi.fn(
		async (
			_reason: "overflow" | "threshold",
			_willRetry: boolean,
			_options?: { keepRecentTokensOverride?: number },
		): Promise<void> => {},
	);
	Reflect.set(session, "_runAutoCompaction", stub);
	return stub;
}

function createUsage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((next) => {
		resolve = next;
	});
	if (!resolve) throw new Error("Deferred resolver was not initialized");
	return { promise, resolve };
}

function bypassFirstPrePromptCompaction(harness: Harness): void {
	const original = Reflect.get(harness.session, "_enforceCompactionBeforeProvider");
	if (typeof original !== "function") {
		throw new Error("AgentSession._enforceCompactionBeforeProvider is not available for retry characterization");
	}
	let bypassed = false;
	Reflect.set(harness.session, "_enforceCompactionBeforeProvider", async (...args: unknown[]) => {
		if (!bypassed) {
			bypassed = true;
			return false;
		}
		return await original.apply(harness.session, args);
	});
}

async function seedSuccessfulContextAboveThreshold(harness: Harness): Promise<void> {
	const model = harness.getModel();
	const timestamp = Date.now() - 1_000;
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "successful context seed" }],
		timestamp: timestamp - 1,
	});
	harness.sessionManager.appendMessage(
		createAssistant(harness, {
			text: "successful response before retryable failure",
			stopReason: "stop",
			totalTokens: (model.contextWindow ?? 10_000) - 999,
			timestamp,
		}),
	);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

function createAssistant(
	harness: Harness,
	options: {
		text?: string;
		stopReason?: AssistantMessage["stopReason"];
		errorMessage?: string;
		totalTokens?: number;
		timestamp?: number;
	},
): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage(options.text ?? "", {
			stopReason: options.stopReason,
			errorMessage: options.errorMessage,
			timestamp: options.timestamp,
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(options.totalTokens ?? 0),
	};
}

function useSummaryStreamFn(
	harness: Harness,
	summary: string,
	onRequest?: (context: TranscriptContext, options: SimpleStreamOptions | undefined) => void,
): () => number {
	let callCount = 0;
	harness.session.agent.streamFunction = (model, context, options) => {
		callCount++;
		onRequest?.(context, options);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				...fauxAssistantMessage(summary),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createUsage(10),
			};
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	return () => callCount;
}

function createBlockingBeforeCompactExtension(): BlockingBeforeCompactExtension {
	let release: ((value: { cancel: true }) => void) | undefined;
	let resolveStarted: ((signal: AbortSignal) => void) | undefined;
	const started = new Promise<AbortSignal>((resolve) => {
		resolveStarted = resolve;
	});
	return {
		started,
		releaseCancel() {
			release?.({ cancel: true });
		},
		extension(pi) {
			pi.on("session_before_compact", async (event) => {
				return await new Promise<{ cancel: true }>((resolve) => {
					release = resolve;
					resolveStarted?.(event.signal);
					event.signal.addEventListener("abort", () => resolve({ cancel: true }), { once: true });
				});
			});
		},
	};
}

async function seedCompactableSession(harness: Harness): Promise<void> {
	harness.settingsManager.applyOverrides({
		compaction: { keepRecentTokens: 1 },
	});
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	harness.sessionManager.appendMessage(
		Object.assign(
			createAssistant(harness, {
				stopReason: "stop",
				totalTokens: 100,
				timestamp: now - 500,
			}),
			{
				content: [{ type: "text" as const, text: "assistant response to compact" }],
			},
		),
	);
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to keep" }],
		timestamp: now,
	});
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

function createResultToolExtension(toolResult: string, compactionSummary?: string, terminate = false) {
	return (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "large_result",
			label: "Large Result",
			description: "Return text for next-turn compaction tests",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: toolResult }],
				details: {},
				terminate,
			}),
		});
		if (compactionSummary !== undefined) {
			pi.on("session_before_compact", async (event) => ({
				compaction: {
					summary: compactionSummary,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		}
	};
}

async function prepareTerminatingOverLimitPrompt(
	harness: Harness,
	contextWindow: number,
	reserveTokens: number,
): Promise<void> {
	const seedTimestamp = Date.now() - 2_000;
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "prior separate prompt context ".repeat(220) }],
		timestamp: seedTimestamp,
	});
	harness.sessionManager.appendMessage(
		createAssistant(harness, {
			text: "prior response",
			stopReason: "stop",
			totalTokens: 700,
			timestamp: seedTimestamp + 1_000,
		}),
	);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	harness.setResponses([
		Object.assign(createAssistant(harness, { stopReason: "toolUse", totalTokens: 700 }), {
			content: [fauxToolCall("large_result", {})],
		}),
		() => {
			throw new Error("provider call 2 must not be reached");
		},
	]);
	await harness.session.prompt("run the terminating result tool");
	expect(estimateContextTokens((await harness.sessionManager.buildSessionContext()).messages).tokens).toBeGreaterThan(
		contextWindow - reserveTokens,
	);
}

describe("AgentSession compaction characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("manually compacts using an extension-provided summary", async () => {
		const summaryUsage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: {
				input: 0.1,
				output: 0.2,
				cacheRead: 0.3,
				cacheWrite: 0.4,
				total: 1,
			},
		};
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary from extension",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							usage: summaryUsage,
							details: { source: "extension" },
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const statsBefore = await harness.session.getSessionStats();

		const result = await harness.session.compact();
		const compactionEntries = (await harness.sessionManager.getEntries()).filter(
			(entry) => entry.type === "compaction",
		);
		const estimatedTokensAfter = harness.session.messages.reduce((sum, message) => sum + estimateTokens(message), 0);

		expect(result.summary).toBe("summary from extension");
		expect(result.usage).toEqual(summaryUsage);
		expect(result.estimatedTokensAfter).toBe(estimatedTokensAfter);
		expect(compactionEntries).toHaveLength(1);
		const compactionEntry = compactionEntries[0];
		if (compactionEntry?.type === "compaction") {
			expect(compactionEntry.usage).toEqual(summaryUsage);
		}
		const statsAfter = await harness.session.getSessionStats();
		expect(statsAfter.tokens.input).toBe(statsBefore.tokens.input + summaryUsage.input);
		expect(statsAfter.tokens.output).toBe(statsBefore.tokens.output + summaryUsage.output);
		expect(statsAfter.tokens.cacheRead).toBe(statsBefore.tokens.cacheRead + summaryUsage.cacheRead);
		expect(statsAfter.tokens.cacheWrite).toBe(statsBefore.tokens.cacheWrite + summaryUsage.cacheWrite);
		expect(statsAfter.cost).toBe(statsBefore.cost + summaryUsage.cost.total);
		// C-AG-4: the fork keeps the prompt in agent state, so the compacted transcript leads with the pinned first
		// user message (oh-my-openagent#9570), then the summary.
		expect(harness.session.messages.slice(0, 2).map((message) => message.role)).toEqual([
			"user",
			"compactionSummary",
		]);
		expect(harness.session.messages.some((message) => message.role === "system")).toBe(false);
	});

	it("checkpoints the replayed system state and folds summarized and retained system patches into it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		// C-AG-4: the fork declares the prompt and tools from agent state and persists no system head,
		// so the checkpoint folds only the system patches recorded in the transcript.
		expect(harness.session.messages.some((message) => message.role === "system")).toBe(false);

		harness.sessionManager.appendMessage({
			role: "system",
			content: "summarized instruction",
			sections: { early: "<early>1</early>" },
			toolsRemoved: [{ name: "bash" }],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept before patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "system",
			content: "retained instruction",
			sections: { extra: "<extra>late</extra>" },
			toolsRemoved: [{ name: "read" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept after patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendCompaction("compacted", firstKeptEntryId, 100);

		const messages = (await harness.sessionManager.buildSessionContext()).messages;
		expect(messages.map((message) => message.role)).toEqual(["system", "user", "compactionSummary", "user", "user"]);
		const checkpoint = messages[0];
		if (checkpoint?.role !== "system") throw new Error("expected checkpoint system message");
		expect(checkpoint.content).toBe("summarized instruction\n\nretained instruction");
		expect(checkpoint.sections).toEqual({
			early: "<early>1</early>",
			extra: "<extra>late</extra>",
		});
		// No transcript-declared tool set exists for the removals to apply to; the session tools are agent state.
		expect(checkpoint.toolsAdded).toBeUndefined();
	});

	it("allows a queued prompt to start when manual compaction ends", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "manual compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("queued response")]);

		let queuedPrompt: Promise<void> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result) {
				expect(harness.session.isCompacting).toBe(false);
				queuedPrompt = harness.session.prompt("queued after compaction");
			}
		});

		await harness.session.compact();
		if (!queuedPrompt) throw new Error("compaction_end did not start the queued prompt");
		await queuedPrompt;

		expect(getUserTexts(harness)).toContain("queued after compaction");
		expect(harness.session.getLastAssistantText()).toBe("queued response");
	});

	it("throws when compacting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		Reflect.set(harness.session.agent.state, "model", undefined);

		await expect(harness.session.compact()).rejects.toThrow("No model selected");
	});

	it("throws when manually compacting a session that fits within keepRecentTokens", async () => {
		// given
		const harness = await createHarness();
		harnesses.push(harness);

		await harness.session.prompt("hi");
		await harness.session.prompt("who are you");

		// when / then
		await expect(harness.session.compact()).rejects.toThrow("Nothing to compact (session too small)");
		const compactionEntries = (await harness.sessionManager.getEntries()).filter(
			(entry) => entry.type === "compaction",
		);
		expect(compactionEntries).toHaveLength(0);
	});

	it("lets a compaction owner serve manual /compact when native preparation is empty (senpi#3354)", async () => {
		// given
		const requested: Array<{ reason: string; nativeOutcome: string; customInstructions?: string }> = [];
		let beforeCompactCalls = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_before_compact", async () => {
						beforeCompactCalls += 1;
						return undefined;
					});
					pi.on("session_compact_requested", async (event) => {
						requested.push({
							reason: event.reason,
							nativeOutcome: event.nativeOutcome,
							customInstructions: event.customInstructions,
						});
						const firstKept = event.branchEntries[0];
						if (!firstKept) throw new Error("expected branch entries");
						return {
							compaction: { summary: "owner summary", firstKeptEntryId: firstKept.id, tokensBefore: 42 },
						};
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		// when
		const result = await harness.session.compact("focus");

		// then
		expect(requested).toEqual([{ reason: "manual", nativeOutcome: "too-small", customInstructions: "focus" }]);
		expect(beforeCompactCalls).toBe(0);
		expect(result.summary).toBe("owner summary");
		const compactionEntries = (await harness.sessionManager.getEntries()).filter(
			(entry) => entry.type === "compaction",
		);
		expect(compactionEntries).toHaveLength(1);
	});

	it("keeps the native refusal when no owner serves the empty-preparation request (senpi#3354)", async () => {
		// given
		let requestedCalls = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_compact_requested", async () => {
						requestedCalls += 1;
						return undefined;
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		// when / then
		await expect(harness.session.compact()).rejects.toThrow("Nothing to compact (session too small)");
		expect(requestedCalls).toBe(1);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
	});

	it("asks the owner inside the lifecycle and reports an already-compacted branch (senpi#3354)", async () => {
		// given
		const outcomes: string[] = [];
		let startedBeforeRequest = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_compact_requested", async (event) => {
						outcomes.push(event.nativeOutcome);
						startedBeforeRequest = harness
							.eventsOfType("compaction_start")
							.some((start) => start.requestId === event.requestId);
						const firstKept = event.branchEntries[0];
						if (!firstKept) throw new Error("expected branch entries");
						return { compaction: { summary: "owner summary", firstKeptEntryId: firstKept.id, tokensBefore: 42 } };
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		const firstKept = (await harness.sessionManager.getBranch())[0];
		if (!firstKept) throw new Error("expected branch entries");
		harness.sessionManager.appendCompaction("earlier summary", firstKept.id, 10);

		// when
		await harness.session.compact();

		// then
		expect(outcomes).toEqual(["already-compacted"]);
		expect(startedBeforeRequest).toBe(true);
	});

	it("serves the request from the first owner that returns a compaction (senpi#3354)", async () => {
		// given
		const calls: string[] = [];
		const owner =
			(name: string, serves: boolean) =>
			(pi: ExtensionAPI): void => {
				pi.on("session_compact_requested", async (event) => {
					calls.push(name);
					const firstKept = event.branchEntries[0];
					if (!serves || !firstKept) return undefined;
					return { compaction: { summary: `${name} summary`, firstKeptEntryId: firstKept.id, tokensBefore: 1 } };
				});
			};
		const harness = await createHarness({
			extensionFactories: [owner("declines", false), owner("first", true), owner("second", true)],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		// when
		const result = await harness.session.compact();

		// then
		expect(calls).toEqual(["declines", "first"]);
		expect(result.summary).toBe("first summary");
	});

	it("treats an abort while the owner is pending as an abort, not a native refusal (senpi#3354)", async () => {
		// given
		const entered = Promise.withResolvers<void>();
		let signalAborted = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_compact_requested", async (event) => {
						entered.resolve();
						await new Promise<void>((resolve) => event.signal.addEventListener("abort", () => resolve()));
						signalAborted = event.signal.aborted;
						return undefined;
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		// when
		const compaction = harness.session.compact();
		compaction.catch(() => undefined);
		await entered.promise;
		harness.session.abortCompaction();

		// then
		await expect(compaction).rejects.not.toThrow(/Nothing to compact|Already compacted/);
		expect(signalAborted).toBe(true);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ aborted: true });
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
	});

	it("drops a superseded owner's late result without touching the compaction that superseded it (senpi#3354)", async () => {
		// given
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let calls = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_compact_requested", async (event) => {
						const call = ++calls;
						const firstKept = event.branchEntries[0];
						if (!firstKept) throw new Error("expected branch entries");
						if (call === 1) {
							firstEntered.resolve();
							await releaseFirst.promise;
						}
						const summary = call === 1 ? "stale summary" : "current summary";
						return { compaction: { summary, firstKeptEntryId: firstKept.id, tokensBefore: 1 } };
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("hi");

		// when
		const first = harness.session.compact();
		first.catch(() => undefined);
		await firstEntered.promise;
		const second = await harness.session.compact();
		releaseFirst.resolve();

		// then
		await expect(first).rejects.not.toThrow(/Nothing to compact|Already compacted/);
		expect(second.summary).toBe("current summary");
		const compactions = (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({ summary: "current summary" });
		const secondRequestId = harness.eventsOfType("compaction_start").at(-1)?.requestId;
		const secondEnds = harness.eventsOfType("compaction_end").filter((end) => end.requestId === secondRequestId);
		expect(secondEnds).toHaveLength(1);
		expect(secondEnds[0]).not.toMatchObject({ aborted: true });
	});

	it("throws when compacting without configured auth", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			withConfiguredAuth: false,
		});
		harnesses.push(harness);

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "first user" }],
			timestamp: Date.now() - 2000,
		});
		harness.sessionManager.appendMessage(createAssistant(harness, { text: "first assistant", totalTokens: 100 }));
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "second user" }],
			timestamp: Date.now(),
		});

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
	});

	it("manually compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			withConfiguredAuth: false,
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary from custom stream");
		expect(getStreamCallCount()).toBe(1);
	});

	it("manually compacts with provider-resolved bearer auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const model = harness.getModel();
		harness.session.modelRuntime.registerNativeProvider({
			id: model.provider,
			name: "Faux bearer provider",
			auth: {
				apiKey: {
					name: "Faux bearer token",
					resolve: async () => ({
						auth: { headers: { Authorization: "Bearer ambient-token" } },
						source: "ambient bearer token",
					}),
				},
			},
			getModels: () => harness.models,
			stream: () => createAssistantMessageEventStream(),
			streamSimple: () => createAssistantMessageEventStream(),
		});
		await seedCompactableSession(harness);
		const summaryResponse = (_context: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			expect(options?.apiKey).toBeUndefined();
			expect(options?.headers).toEqual({ Authorization: "Bearer ambient-token" });
			return fauxAssistantMessage("summary with bearer auth");
		};
		harness.setResponses([summaryResponse]);

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary with bearer auth");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("uses the standalone compaction request context", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);

		const transformContext = vi.fn(async (messages: AgentMessage[]) => messages);
		harness.session.agent.transformContext = transformContext;
		harness.session.agent.sessionId = "active-routing-session";
		harness.session.agent.transport = "websocket";

		let requestContext: TranscriptContext | undefined;
		let requestOptions: SimpleStreamOptions | undefined;
		useSummaryStreamFn(harness, "standalone summary", (context, options) => {
			requestContext = context;
			requestOptions = options;
		});

		await harness.session.compact();

		expect(transformContext).toHaveBeenCalledTimes(1);
		expect(getCurrentSystemPrompt(requestContext?.messages ?? [])).not.toBe(harness.session.agent.state.systemPrompt);
		expect(getCurrentTools(requestContext?.messages ?? [])).toEqual([]);
		expect(JSON.stringify(requestContext?.messages)).toContain("<conversation>");
		expect(requestOptions).toMatchObject({ cacheRetention: "none" });
		expect(requestOptions?.sessionId).not.toBe("active-routing-session");
		expect(requestOptions?.transport).toBeUndefined();
	});

	it("uses the active provider prefix for experimental cache-friendly compaction", async () => {
		const previousExperimental = process.env.SENPI_EXPERIMENTAL;
		process.env.SENPI_EXPERIMENTAL = "1";
		try {
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
			});
			harnesses.push(harness);
			await seedCompactableSession(harness);
			harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
			harness.session.agent.sessionId = "active-routing-session";
			harness.session.agent.transport = "websocket";

			let requestContext: TranscriptContext | undefined;
			let requestOptions: SimpleStreamOptions | undefined;
			useSummaryStreamFn(harness, "cache-friendly summary", (context, options) => {
				requestContext = context;
				requestOptions = options;
			});

			await harness.session.compact();

			expect(getCurrentSystemPrompt(requestContext?.messages ?? [])).toBe(harness.session.agent.state.systemPrompt);
			// C-AG-3: the transcript carries tool declarations, not the executable agent tools.
			expect(getCurrentTools(requestContext?.messages ?? [])).toEqual(
				harness.session.agent.state.tools.map(toToolDeclaration),
			);
			expect(JSON.stringify(requestContext?.messages)).not.toContain("<conversation>");
			expect(requestOptions).toMatchObject({
				cacheRetention: "short",
				affinitySessionId: harness.sessionManager.getSessionId(),
				transport: "websocket",
			});
			expect(requestOptions).not.toHaveProperty("toolChoice");
			expect(requestOptions?.sessionId).not.toBe(harness.sessionManager.getSessionId());
		} finally {
			if (previousExperimental === undefined) {
				delete process.env.SENPI_EXPERIMENTAL;
			} else {
				process.env.SENPI_EXPERIMENTAL = previousExperimental;
			}
		}
	});

	it("persists usage from pi-generated manual compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		await seedCompactableSession(harness);
		useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		const compactionEntries = (await harness.sessionManager.getEntries()).filter(
			(entry) => entry.type === "compaction",
		);
		expect(result.usage).toEqual(createUsage(10));
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEntries[0]?.type === "compaction" ? compactionEntries[0].usage : undefined).toEqual(
			createUsage(10),
		);
	});

	it("auto-compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			withConfiguredAuth: false,
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "auto summary from custom stream");

		await runAutoCompaction(harness.session, "threshold", false);

		const compactionEntries = (await harness.sessionManager.getEntries()).filter(
			(entry) => entry.type === "compaction",
		);
		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEnd?.result?.estimatedTokensAfter).toBeGreaterThan(0);
		expect(getStreamCallCount()).toBe(1);
	});

	it("balances auto-compaction events when there is nothing to prepare", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		await runAutoCompaction(harness.session, "threshold", false);

		const compactionEvents = harness.events.filter(
			(event) => event.type === "compaction_start" || event.type === "compaction_end",
		);
		expect(compactionEvents).toEqual([
			expect.objectContaining({
				type: "compaction_start",
				reason: "threshold",
				requestId: expect.any(String),
			}),
			expect.objectContaining({
				type: "compaction_end",
				reason: "threshold",
				result: undefined,
				aborted: false,
				willRetry: false,
				requestId: expect.any(String),
			}),
		]);
		expect(compactionEvents[1]?.requestId).toBe(compactionEvents[0]?.requestId);
	});

	it("publishes an aborted preflight end after a start listener aborts auto-compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start" && event.reason === "threshold") {
				harness.session.abortCompaction();
			}
		});

		await runAutoCompaction(harness.session, "threshold", false);

		// Consumers open UI state (progress indicator, Escape override) on compaction_start and
		// close it only on compaction_end, so a same-controller abort must stay balanced.
		expect(harness.eventsOfType("compaction_start")).toEqual([
			expect.objectContaining({
				type: "compaction_start",
				reason: "threshold",
				requestId: expect.any(String),
			}),
		]);
		expect(harness.eventsOfType("compaction_end")).toEqual([
			expect.objectContaining({
				type: "compaction_end",
				reason: "threshold",
				result: undefined,
				aborted: true,
				willRetry: false,
				requestId: harness.eventsOfType("compaction_start")[0]?.requestId,
			}),
		]);
	});

	it("does not consume overflow recovery when a start listener aborts preflight auto-compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const timestamp = Date.now();
		const firstOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp,
		});
		const secondOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: timestamp + 1,
		});
		const userMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "continue" }],
			timestamp: timestamp - 1,
		};
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start" && event.reason === "overflow") {
				harness.session.abortCompaction();
			}
		});

		harness.session.agent.state.messages = [userMessage, firstOverflow];
		await checkCompaction(harness.session, firstOverflow);
		harness.session.agent.state.messages = [userMessage, secondOverflow];
		await checkCompaction(harness.session, secondOverflow);

		const overflowStarts = harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow");
		const overflowEnds = harness.eventsOfType("compaction_end").filter((event) => event.reason === "overflow");
		expect(overflowStarts).toHaveLength(2);
		expect(overflowEnds).toEqual([
			expect.objectContaining({
				result: undefined,
				aborted: true,
				willRetry: false,
			}),
			expect.objectContaining({
				result: undefined,
				aborted: true,
				willRetry: false,
			}),
		]);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
	});

	it("retains overflow retry exhaustion when a start listener supersedes preflight auto-compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const timestamp = Date.now();
		const firstOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp,
		});
		const secondOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: timestamp + 1,
		});
		const userMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "continue" }],
			timestamp: timestamp - 1,
		};
		// Every overflow rung is superseded by a listener's threshold compaction: a
		// superseded rung stays spent, so the ladder still runs out after two of them.
		const supersedingCompactions: Promise<void>[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start" && event.reason === "overflow") {
				supersedingCompactions.push(runAutoCompaction(harness.session, "threshold", false));
			}
		});

		harness.session.agent.state.messages = [userMessage, firstOverflow];
		await checkCompaction(harness.session, firstOverflow);
		expect(supersedingCompactions).toHaveLength(1);
		await Promise.all(supersedingCompactions);
		harness.session.agent.state.messages = [userMessage, secondOverflow];
		await checkCompaction(harness.session, secondOverflow);
		expect(supersedingCompactions).toHaveLength(2);
		await Promise.all(supersedingCompactions);

		const thirdOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: timestamp + 2,
		});
		harness.session.agent.state.messages = [userMessage, thirdOverflow];
		await checkCompaction(harness.session, thirdOverflow);
		expect(supersedingCompactions).toHaveLength(2);

		const terminalOverflowFailures = harness
			.eventsOfType("compaction_end")
			.filter((event) =>
				event.errorMessage?.startsWith("Context overflow recovery failed after two compact-and-retry attempts"),
			);
		expect(terminalOverflowFailures).toHaveLength(1);
	});

	it("does not emit compaction events for a normal response below the threshold", async () => {
		// given
		const harness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1000 } },
			models: [{ id: "faux-1", contextWindow: 200_000 }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("plain response")]);

		// when
		await harness.session.prompt("hello");

		// then
		expect(harness.session.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(0);
	});

	it("compacts trailing tool results before provider call 2 when they push context over the threshold", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const threshold = contextWindow - reserveTokens;
		const largeToolResult = "tool output ".repeat(300);
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [createResultToolExtension(largeToolResult, "tool result threshold summary")],
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		// The faux provider bills call 1 against the REAL dynamic system prompt plus the tool
		// schema (~3.3k tokens at the time of writing), so the seed only tops the context up: it
		// must leave call 1 under the threshold while the 300-repeat tool result alone carries the
		// assembled context over it. Keep the seed well clear of the boundary; the prompt grows.
		harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: Date.now() });
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "prior context ".repeat(100) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: seedTimestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		let call2Context = "";
		let compactionEndsAtCall2 = 0;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			(context) => {
				call2Context = JSON.stringify(context.messages);
				compactionEndsAtCall2 = harness.eventsOfType("compaction_end").length;
				return fauxAssistantMessage("done after compaction");
			},
		]);

		// when
		await harness.session.prompt("run the large result tool");

		// then
		const persistedMessages = (await harness.sessionManager.getEntries())
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message);
		const toolCallResponse = persistedMessages.find(
			(message) => message.role === "assistant" && message.stopReason === "toolUse",
		);
		const toolResult = persistedMessages.find((message) => message.role === "toolResult");
		if (toolCallResponse?.role !== "assistant" || toolResult?.role !== "toolResult") {
			throw new Error("Expected a successful assistant tool call and its appended tool result");
		}
		const assembledContext = estimateContextTokens([toolCallResponse, toolResult]);
		// shouldCompact() triggers on `tokens > contextWindow - reserve`, so a call-1 response that
		// lands exactly on the threshold still did not require compaction. Asserting a strict `<`
		// here made the test fail whenever the estimate rounded onto the boundary.
		expect(toolCallResponse.usage.totalTokens).toBeLessThanOrEqual(threshold);
		expect(assembledContext.tokens).toBeGreaterThan(threshold);
		expect(compactionEndsAtCall2).toBe(1);
		expect(call2Context).toContain("tool result threshold summary");
		expect(call2Context).toContain(largeToolResult);
		expect(call2Context).not.toContain("prior context ");
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
			reason: "threshold",
			aborted: false,
			willRetry: false,
			accepted: true,
		});
	});

	it("compacts a terminating tool result before the next separate user prompt", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const threshold = contextWindow - reserveTokens;
		const largeToolResult = "terminating tool output ".repeat(450);
		const compactionSummary = "terminating tool result summary";
		let call2Context = "";
		let compactionEndsAtCall2 = 0;
		const harness = await createHarnessWithMinimalRequestPrefix({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [createResultToolExtension(largeToolResult, compactionSummary, true)],
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: Date.now() });
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "prior terminating context ".repeat(220) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: seedTimestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		const terminatingToolCall = Object.assign(createAssistant(harness, { stopReason: "toolUse", totalTokens: 700 }), {
			content: [fauxToolCall("large_result", {})],
		});
		harness.setResponses([
			terminatingToolCall,
			(context) => {
				call2Context = JSON.stringify(context.messages);
				compactionEndsAtCall2 = harness.eventsOfType("compaction_end").length;
				return createAssistant(harness, {
					text: "done after pre-prompt compaction",
					stopReason: "stop",
					totalTokens: 1_000,
				});
			},
		]);

		await harness.session.prompt("run the terminating result tool");
		const toolResult = harness.session.messages.find((message) => message.role === "toolResult");
		if (toolResult?.role !== "toolResult") {
			throw new Error("Expected the terminating tool result in the persisted session context");
		}
		const persistedContext = estimateContextTokens((await harness.sessionManager.buildSessionContext()).messages);
		// Same boundary as above: the tool call alone must not have been over the compaction
		// trigger, and the trigger is a strict `>`.
		expect(terminatingToolCall.usage.totalTokens).toBeLessThanOrEqual(threshold);
		expect(persistedContext.tokens).toBeGreaterThan(threshold);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);

		// when
		await harness.session.prompt("continue after the terminating tool");

		// then
		expect(compactionEndsAtCall2).toBe(1);
		expect(call2Context).toContain(compactionSummary);
		expect(call2Context).toContain(largeToolResult);
		expect(call2Context).not.toContain("prior terminating context ");
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("stops before a separate prompt provider call when required pre-prompt compaction is cancelled", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const largeToolResult = "terminating oversized output ".repeat(350);
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [
				createResultToolExtension(largeToolResult, undefined, true),
				(pi) => {
					pi.on("session_before_compact", async () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(harness);
		await prepareTerminatingOverLimitPrompt(harness, contextWindow, reserveTokens);

		// when / then
		await expect(harness.session.prompt("continue after cancelled compaction")).rejects.toThrow(
			"Context remains above the compaction threshold because compaction did not complete",
		);
		expect(harness.faux.state.callCount).toBe(1);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({
				reason: "pre_prompt",
				accepted: false,
				rejectionCause: "cancelled-by-extension",
			}),
		);
	});

	it("stops before a separate prompt provider call when required pre-prompt compaction would remain oversized", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const largeToolResult = "terminating oversized output ".repeat(350);
		const oversizedSummary = "irreducibly oversized summary ".repeat(2_000);
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [createResultToolExtension(largeToolResult, oversizedSummary, true)],
		});
		harnesses.push(harness);
		await prepareTerminatingOverLimitPrompt(harness, contextWindow, reserveTokens);

		// when / then
		await expect(harness.session.prompt("continue after oversized compaction")).rejects.toThrow(
			"Context remains above the compaction threshold because compaction did not complete",
		);
		expect(harness.faux.state.callCount).toBe(1);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({
				reason: "pre_prompt",
				accepted: false,
				rejectionCause: "would-overflow",
			}),
		);
	});

	it("preserves a constructor-supplied next-turn callback after rebuilding compacted context", async () => {
		// given
		const largeToolResult = "callback tool output ".repeat(300);
		const compactionSummary = "callback-preserved summary";
		const callbackContexts: string[] = [];
		const prepareNextTurnWithContext = vi.fn(async (turn) => {
			callbackContexts.push(JSON.stringify(turn.context.messages));
			return undefined;
		});
		const harness = await createHarness({
			settings: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					reserveTokens: 1_000,
				},
				retry: { enabled: false },
			},
			models: [{ id: "faux-1", contextWindow: 5_000 }],
			extensionFactories: [createResultToolExtension(largeToolResult, compactionSummary)],
			prepareNextTurnWithContext,
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: Date.now() });
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "callback prior context ".repeat(220) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: seedTimestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done after callback", {
				stopReason: "error",
				errorMessage: "test complete",
			}),
		]);

		// when
		await harness.session.prompt("run the callback result tool");

		// then
		expect(prepareNextTurnWithContext).toHaveBeenCalledTimes(1);
		expect(callbackContexts[0]).toContain(compactionSummary);
		expect(callbackContexts[0]).toContain(largeToolResult);
		expect(callbackContexts[0]).not.toContain("callback prior context ");
	});

	it("retains a constructor next-turn context transform in the provider request after compaction", async () => {
		const largeToolResult = "transformed callback tool output ".repeat(300);
		const compactionSummary = "transform-before-next-turn summary";
		const injectedMarker = "INJECTED_NEXT_TURN_CONTEXT";
		const callbackInputs: string[] = [];
		let continuationRequest = "";
		const prepareNextTurnWithContext = vi.fn(async (turn: PrepareNextTurnContext) => {
			callbackInputs.push(JSON.stringify(turn.context.messages));
			return {
				context: {
					...turn.context,
					messages: [
						{
							role: "user" as const,
							content: [{ type: "text" as const, text: injectedMarker }],
							timestamp: Date.now(),
						},
						...turn.context.messages.filter((message) => message.role !== "compactionSummary").reverse(),
					],
				},
			};
		});
		const harness = await createHarness({
			settings: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					reserveTokens: 1_000,
				},
				retry: { enabled: false },
			},
			models: [{ id: "faux-1", contextWindow: 5_000 }],
			extensionFactories: [createResultToolExtension(largeToolResult, compactionSummary)],
			prepareNextTurnWithContext,
		});
		harnesses.push(harness);
		const timestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "transform prior context ".repeat(220) }],
			timestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: timestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			(context) => {
				continuationRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("done after transformed callback");
			},
		]);

		await harness.session.prompt("run the transformed callback result tool");

		expect(prepareNextTurnWithContext).toHaveBeenCalled();
		expect(callbackInputs).toContainEqual(expect.stringContaining(compactionSummary));
		expect(continuationRequest).toContain(injectedMarker);
		expect(continuationRequest).not.toContain(compactionSummary);
		expect(continuationRequest.indexOf(injectedMarker)).toBeLessThan(continuationRequest.indexOf(largeToolResult));
	});

	it("reapplies a late constructor next-turn transform to the post-compaction provider request", async () => {
		// given a constructor callback that suspends mid-turn and transforms the
		// context (inject + redact + reorder), and a queue that arrives while the
		// callback is suspended so the second admission sample compacts.
		const callbackStarted = createDeferred();
		const releaseCallback = createDeferred();
		const injectedMarker = "INJECTED_LATE_CALLBACK_CONTEXT";
		const compactionSummary = "late callback compaction summary";
		const queuedText = "queued while the next-turn callback is suspended";
		let continuationRequest = "";
		const prepareNextTurnWithContext = vi.fn(async (turn: PrepareNextTurnContext) => {
			callbackStarted.resolve();
			await releaseCallback.promise;
			return {
				context: {
					...turn.context,
					messages: [
						{
							role: "user" as const,
							content: [{ type: "text" as const, text: injectedMarker }],
							timestamp: Date.now(),
						},
						...turn.context.messages.filter((message) => message.role !== "compactionSummary").reverse(),
					],
				},
			};
		});
		const harness = await createHarness({
			settings: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					reserveTokens: 1_000,
				},
				retry: { enabled: false },
			},
			models: [{ id: "faux-1", contextWindow: 5_000 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: compactionSummary,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
			prepareNextTurnWithContext,
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "late callback prior context ".repeat(220) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: seedTimestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		const model = harness.getModel();
		harness.setResponses([
			{
				...fauxAssistantMessage("first response before the queued admission"),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createUsage(4_500),
			},
			(context) => {
				continuationRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("response after the queued admission");
			},
		]);

		// when the first turn completes, the callback suspends, a queue arrives, and
		// the second admission sample compacts before the continuation request.
		const promptPromise = harness.session.prompt("trigger the late next-turn callback");
		void promptPromise.catch(() => undefined);
		await callbackStarted.promise;
		await harness.session.steer(queuedText);
		releaseCallback.resolve();
		await promptPromise;

		// then the queued admission did compact exactly once, and the provider
		// request for the drained queue still respects the host transformation
		// (reapplied on the post-compaction context), not the raw compacted state.
		expect(prepareNextTurnWithContext).toHaveBeenCalled();
		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
		expect(continuationRequest).toContain(injectedMarker);
		expect(continuationRequest).not.toContain(compactionSummary);
		expect(continuationRequest.indexOf(injectedMarker)).toBeGreaterThanOrEqual(0);
		expect(continuationRequest.indexOf(injectedMarker)).toBeLessThan(continuationRequest.indexOf(queuedText));
	});

	it("applies the provider context transform to inline compaction summarization", async () => {
		// given
		const sensitiveToolOutput = "SENSITIVE_TOOL_OUTPUT";
		const permittedToolOutput = "PERMITTED_TOOL_OUTPUT";
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const largeToolResult = "tool output ".repeat(300);
		const priorToolResult = `${sensitiveToolOutput}\n${permittedToolOutput}`;
		const priorToolCall = fauxToolCall("prior_tool", {});
		const compactionSummary = "provider-generated callback summary";
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [
				createResultToolExtension(largeToolResult),
				(pi) => {
					pi.on("context", async (event) => ({
						messages: event.messages.map((message) => {
							if (message.role !== "toolResult") return message;
							return {
								...message,
								content: message.content.map((content) =>
									content.type === "text"
										? {
												...content,
												text: content.text.replaceAll(sensitiveToolOutput, ""),
											}
										: content,
								),
							};
						}),
					}));
				},
			],
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "prior context ".repeat(220) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			Object.assign(
				createAssistant(harness, {
					stopReason: "toolUse",
					totalTokens: 700,
					timestamp: seedTimestamp + 500,
				}),
				{ content: [priorToolCall] },
			),
		);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: priorToolCall.id,
			toolName: "prior_tool",
			content: [{ type: "text", text: priorToolResult }],
			details: {},
			isError: false,
			timestamp: seedTimestamp + 1_000,
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(compactionSummary),
			fauxAssistantMessage("provider-generated turn prefix summary"),
			fauxAssistantMessage("done after callback-filtered compaction"),
		]);

		// when
		await harness.session.prompt("run the sensitive result tool");

		// then
		const callLog = harness.faux.getCallLog();
		const historyCompactionContext = JSON.stringify(callLog[1]?.context.messages ?? []);
		const turnPrefixCompactionContext = JSON.stringify(callLog[2]?.context.messages ?? []);
		const continuationProviderContext = JSON.stringify(callLog[3]?.context.messages ?? []);
		expect(historyCompactionContext).toContain(permittedToolOutput);
		expect(historyCompactionContext).not.toContain(sensitiveToolOutput);
		expect(turnPrefixCompactionContext).not.toContain(sensitiveToolOutput);
		expect(continuationProviderContext).toContain(compactionSummary);
		expect(continuationProviderContext).not.toContain(sensitiveToolOutput);
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({ reason: "threshold", accepted: true }),
		);
	});

	it("applies the provider context transform to a persisted previous summary", async () => {
		// given
		const sensitiveSummary = "SENSITIVE_PREVIOUS_SUMMARY";
		const injectedDirective = "INJECTED_SAFETY_DIRECTIVE";
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("updated summary")]);
		const transformContext = vi.fn(async (messages: AgentMessage[]) => [
			...messages.map((message) => {
				if (message.role !== "user" || typeof message.content === "string") return message;
				return {
					...message,
					content: message.content.map((content) =>
						content.type === "text"
							? {
									...content,
									text: content.text.replaceAll(sensitiveSummary, ""),
								}
							: content,
					),
				};
			}),
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: injectedDirective }],
				timestamp: Date.now(),
			},
		]);

		// when
		await generateSummary(
			[
				{
					role: "user",
					content: [{ type: "text", text: "new conversation content" }],
					timestamp: Date.now(),
				},
			],
			harness.getModel(),
			1_000,
			"faux-key",
			undefined,
			undefined,
			undefined,
			sensitiveSummary,
			undefined,
			undefined,
			undefined,
			undefined,
			transformContext,
		);

		// then
		const providerContext = JSON.stringify(harness.faux.getCallLog()[0]?.context.messages ?? []);
		expect(transformContext).toHaveBeenCalledTimes(1);
		expect(providerContext).not.toContain(sensitiveSummary);
		expect(providerContext).toContain("new conversation content");
		expect(providerContext.split(injectedDirective)).toHaveLength(2);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("stops before provider call 2 when required inline threshold compaction is cancelled", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const largeToolResult = "tool output ".repeat(300);
		const harness = await createHarness({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens },
			},
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [
				createResultToolExtension(largeToolResult),
				(pi) => {
					pi.on("session_before_compact", async () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(harness);
		const seedTimestamp = Date.now() - 2_000;
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "prior context ".repeat(220) }],
			timestamp: seedTimestamp,
		});
		harness.sessionManager.appendMessage(
			createAssistant(harness, {
				text: "prior response",
				stopReason: "stop",
				totalTokens: 700,
				timestamp: seedTimestamp + 1_000,
			}),
		);
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
		]);

		// when
		await harness.session.prompt("run the large result tool");

		// then
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.agent.state.errorMessage).toContain(
			"Context remains above the compaction threshold because compaction did not complete",
		);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({
				reason: "threshold",
				accepted: false,
				rejectionCause: "cancelled-by-extension",
			}),
		);
	});

	it("continues to provider call 2 without compaction when trailing tool results stay below the threshold", async () => {
		// given
		const harness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1_000 } },
			models: [{ id: "faux-1", contextWindow: 5_000 }],
			extensionFactories: [createResultToolExtension("small tool output")],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done without compaction"),
		]);

		// when
		await harness.session.prompt("run the small result tool");

		// then
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(0);
	});

	it("continues to provider call 2 without compaction when compaction is disabled", async () => {
		// given
		const contextWindow = 5_000;
		const reserveTokens = 1_000;
		const threshold = contextWindow - reserveTokens;
		const largeToolResult = "tool output ".repeat(2_000);
		const harness = await createHarness({
			settings: { compaction: { enabled: false, reserveTokens } },
			models: [{ id: "faux-1", contextWindow }],
			extensionFactories: [createResultToolExtension(largeToolResult)],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done with compaction disabled"),
		]);

		// when
		await harness.session.prompt("run the large result tool");

		// then
		const toolResult = harness.session.messages.find((message) => message.role === "toolResult");
		if (toolResult?.role !== "toolResult") {
			throw new Error("Expected the large tool result in the session context");
		}
		expect(estimateTokens(toolResult)).toBeGreaterThan(threshold);
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(0);
	});

	it("notifies extensions when auto-compaction fails", async () => {
		const failedEvents: Array<{
			reason: "manual" | "threshold" | "overflow";
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
		}> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_compact_failed", async (event) => {
						failedEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);
		harness.session.agent.streamFunction = () => {
			throw new Error("summary generator blew up");
		};
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(false);

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: false,
			willRetry: false,
			errorMessage: formatCompactionFailure("auto-compaction", "summary generator blew up"),
		});
		expect(failedEvents).toEqual([
			expect.objectContaining({
				type: "session_compact_failed",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				fromExtension: false,
				errorMessage: formatCompactionFailure("auto-compaction", "summary generator blew up"),
			}),
		]);
	});

	it("compacts and resumes after a length stop below the desired output limit", async () => {
		const harness = await createHarnessWithMinimalRequestPrefix({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);
		harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: Date.now() });
		harness.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		expect(harness.session.getLastAssistantText()).toBe("completed response");
	});

	it("does not compact when a length stop reaches the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(400), { stopReason: "length" })]);

		await harness.session.prompt("hello");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("stops after two compact-and-retries when a third response is also truncated", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		let timestamp = Date.now();
		harness.setResponses([
			() =>
				fauxAssistantMessage("x".repeat(64), {
					stopReason: "length",
					timestamp: ++timestamp,
				}),
			() =>
				fauxAssistantMessage("y".repeat(64), {
					stopReason: "length",
					timestamp: ++timestamp,
				}),
			() =>
				fauxAssistantMessage("z".repeat(64), {
					stopReason: "length",
					timestamp: ++timestamp,
				}),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow")).toHaveLength(2);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toBe(
			"Context overflow recovery failed after two compact-and-retry attempts. Try reducing context or switching to a larger-context model.",
		);
	});

	it("keeps overflow wording when a repeated length stop fills the context window", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100, maxTokens: 100 }],
		});
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const lengthOverflowMessage = createAssistant(harness, {
			stopReason: "length",
			totalTokens: 100,
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(lengthOverflowMessage);
		await sessionInternals._checkCompaction({
			...lengthOverflowMessage,
			timestamp: Date.now() + 1,
		});
		await sessionInternals._checkCompaction({
			...lengthOverflowMessage,
			timestamp: Date.now() + 2,
		});

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(2);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after two compact-and-retry attempts. Try reducing context or switching to a larger-context model.",
		);
	});

	it("cancels in-progress manual compaction when abortCompaction is called", async () => {
		const blocking = createBlockingBeforeCompactExtension();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [blocking.extension],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");

		const compactPromise = harness.session.compact();
		await blocking.started;
		harness.session.abortCompaction();

		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
	});

	it("cancels in-progress manual compaction when the session is aborted", async () => {
		// given
		const blocker = createBlockingBeforeCompactExtension();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [blocker.extension],
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);

		const compactPromise = harness.session.compact();
		const signal = await blocker.started;

		// when
		await harness.session.abort();
		const signalWasAborted = signal.aborted;
		blocker.releaseCancel();

		// then
		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
		expect(signalWasAborted).toBe(true);
	});

	it("cancels in-progress manual compaction when switching to a larger-context model", async () => {
		// given
		const blocker = createBlockingBeforeCompactExtension();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			models: [
				{ id: "small", contextWindow: 32_000 },
				{ id: "large", contextWindow: 800_000 },
			],
			extensionFactories: [blocker.extension],
		});
		harnesses.push(harness);
		await seedCompactableSession(harness);
		const largeModel = harness.getModel("large");
		if (!largeModel) {
			throw new Error("Expected large model");
		}

		const compactPromise = harness.session.compact();
		const signal = await blocker.started;

		// when
		await harness.session.setModel(largeModel);
		const signalWasAborted = signal.aborted;
		blocker.releaseCancel();

		// then
		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
		expect(signalWasAborted).toBe(true);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			0,
		);
	});

	it("resumes after threshold compaction when only agent-level queued messages exist", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "auto compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		harness.session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "queued custom" }],
			display: false,
			timestamp: Date.now(),
		});

		const continueSpy = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();

		await runAutoCompaction(harness.session, "threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("compacts a retryable zero-usage error before retrying when the prior context is above threshold", async () => {
		let acceptedCompactionsAtRetryProviderCall = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 1_000 }],
			settings: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					reserveTokens: 1_000,
				},
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "retry threshold summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		await seedSuccessfulContextAboveThreshold(harness);
		bypassFirstPrePromptCompaction(harness);
		harness.setResponses([
			createAssistant(harness, {
				stopReason: "error",
				errorMessage: "overloaded_error",
				totalTokens: 0,
			}),
			() => {
				acceptedCompactionsAtRetryProviderCall = harness
					.eventsOfType("compaction_end")
					.filter((event) => event.reason === "threshold" && event.accepted).length;
				return fauxAssistantMessage("retry succeeded after compaction");
			},
		]);

		await harness.session.prompt("trigger zero-usage retryable failure");

		expect(harness.faux.state.callCount).toBe(2);
		expect(acceptedCompactionsAtRetryProviderCall).toBe(1);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(
			1,
		);
	});

	it("retains queues and skips the retry provider call when required retry compaction is rejected", async () => {
		const providerStarted = createDeferred();
		const releaseError = createDeferred();
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 1_000 }],
			settings: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					reserveTokens: 1_000,
				},
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => ({
						cancel: true,
						rejectionCause: "cancelled-by-extension",
						reason: "retry compaction rejected",
					}));
				},
			],
		});
		harnesses.push(harness);
		await seedSuccessfulContextAboveThreshold(harness);
		bypassFirstPrePromptCompaction(harness);
		harness.setResponses([
			async () => {
				providerStarted.resolve();
				await releaseError.promise;
				return createAssistant(harness, {
					stopReason: "error",
					errorMessage: "overloaded_error",
					totalTokens: 0,
				});
			},
			fauxAssistantMessage("retry provider must not run"),
		]);

		const prompt = harness.session.prompt("trigger rejected retry compaction");
		await providerStarted.promise;
		await harness.session.followUp("retain retry follow-up");
		releaseError.resolve();
		await prompt;

		expect(harness.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({
				reason: "threshold",
				accepted: false,
				rejectionCause: "cancelled-by-extension",
			}),
		);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getFollowUpMessages()).toEqual(["retain retry follow-up"]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
	});

	it("climbs two compaction rungs, the second summary-only, before giving up on an overflow", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const overflowMessage = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await checkCompaction(harness.session, overflowMessage);
		await checkCompaction(harness.session, {
			...overflowMessage,
			timestamp: Date.now() + 1,
		});
		await checkCompaction(harness.session, {
			...overflowMessage,
			timestamp: Date.now() + 2,
		});

		expect(runAutoCompactionSpy.mock.calls).toEqual([
			["overflow", true],
			["overflow", true, { keepRecentTokensOverride: 0 }],
		]);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after two compact-and-retry attempts. Try reducing context or switching to a larger-context model.",
		);
	});

	it("gives a new prompt a fresh recovery budget after overflow recovery already failed (oh-my-openagent#8411)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const firstOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const secondOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now() + 1,
		});
		const userMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "continue" }],
			timestamp: Date.now() - 1,
		};
		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		const prePromptCompactionStub = vi.fn(async (): Promise<boolean> => false);
		Reflect.set(harness.session, "_runPrePromptCompaction", prePromptCompactionStub);

		//#given - overflow recovery already spent every rung inside the previous turn
		await checkCompaction(harness.session, firstOverflow);
		await checkCompaction(harness.session, secondOverflow);
		harness.session.agent.state.messages = [userMessage, secondOverflow];
		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(2);

		//#when - a continuation starts another turn while the latest assistant is still overflowed
		const prompt = harness.session.prompt("continue goal");

		//#then - the new turn gets its own overflow compaction instead of the previous turn's stale latch
		await expect(prompt).rejects.toThrow(
			"Context remains above the compaction threshold because compaction did not complete",
		);
		expect(prePromptCompactionStub).toHaveBeenCalledTimes(1);
		expect(prePromptCompactionStub.mock.calls[0]?.slice(2)).toEqual(["overflow", true, false, undefined]);
	});

	it("does not consume the overflow compact-and-retry attempt when compaction fails before retrying", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const firstOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const secondOverflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now() + 1,
		});
		const userMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "continue" }],
			timestamp: Date.now() - 1,
		};

		harness.session.agent.state.messages = [userMessage, firstOverflow];
		await checkCompaction(harness.session, firstOverflow);
		harness.session.agent.state.messages = [userMessage, secondOverflow];
		await checkCompaction(harness.session, secondOverflow);

		const overflowStarts = harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow");
		const overflowEnds = harness.eventsOfType("compaction_end").filter((event) => event.reason === "overflow");
		const terminalOverflowFailures = overflowEnds.filter((event) =>
			event.errorMessage?.startsWith("Context overflow recovery failed after two compact-and-retry attempts"),
		);
		expect(overflowStarts).toHaveLength(2);
		expect(overflowEnds).toHaveLength(2);
		expect(terminalOverflowFailures).toHaveLength(0);
	});

	it("auto-retries overflow recovery when a provider alias differs but current context is still near the limit", async () => {
		const harness = await createHarness({
			api: "openai-codex-responses",
			provider: "chatgpt-subscription",
			models: [
				{
					id: "gpt-5.5",
					contextWindow: 272_000,
				},
			],
			settings: { compaction: { enabled: true, reserveTokens: 16_384 } },
		});
		harnesses.push(harness);
		const successfulAssistant = {
			...createAssistant(harness, {
				stopReason: "stop",
				totalTokens: 260_000,
				timestamp: Date.now() - 1_000,
			}),
			provider: "openai",
			model: "gpt-5.5",
		};
		const overflowMessage = {
			...createAssistant(harness, {
				stopReason: "error",
				errorMessage:
					"Your input exceeds the context window of this model. Please adjust your input and try again.",
				timestamp: Date.now(),
			}),
			provider: "openai",
			model: "gpt-5.5",
		};
		harness.session.agent.state.messages = [
			{
				role: "user",
				content: [{ type: "text", text: "initial work" }],
				timestamp: Date.now() - 2_000,
			},
			successfulAssistant,
			{
				role: "user",
				content: [{ type: "text", text: "continue" }],
				timestamp: Date.now() - 500,
			},
			overflowMessage,
		];

		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		await checkCompaction(harness.session, overflowMessage);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("overflow", true);
	});

	it("compacts successful overflow responses without retrying", async () => {
		const harness = await createHarnessWithMinimalRequestPrefix({
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 },
			},
			models: [{ id: "faux-1", contextWindow: 8, maxTokens: 100 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "successful overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("completed answer")]);

		await expect(harness.session.prompt("hello")).resolves.toBeUndefined();

		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEnd).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: false,
		});
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("ignores stale pre-compaction assistant usage on pre-prompt checks", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const staleTimestamp = Date.now() - 10_000;
		const staleAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 610_000,
			timestamp: staleTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: staleTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(staleAssistant);
		const firstKeptEntryId = (await harness.sessionManager.getEntries())[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			staleAssistant.usage.totalTokens,
			undefined,
			false,
		);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "after compaction" }],
			timestamp: Date.now(),
		});

		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		await checkCompaction(harness.session, staleAssistant, false);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("triggers threshold compaction for error messages using the last successful usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const successfulAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: Date.now(),
		});
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now() + 1000,
		});
		harness.session.agent.state.messages = [
			{
				role: "user",
				content: [{ type: "text", text: "hello" }],
				timestamp: Date.now() - 1000,
			},
			successfulAssistant,
			{
				role: "user",
				content: [{ type: "text", text: "retry" }],
				timestamp: Date.now() + 500,
			},
			errorAssistant,
		];

		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		await checkCompaction(harness.session, errorAssistant);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("threshold", false);
	});

	it("does not trigger threshold compaction for error messages when no prior usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{
				role: "user",
				content: [{ type: "text", text: "hello" }],
				timestamp: Date.now() - 1000,
			},
			errorAssistant,
		];

		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		await checkCompaction(harness.session, errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction when only kept pre-compaction usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const preCompactionTimestamp = Date.now() - 10_000;
		const keptAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: preCompactionTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: preCompactionTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(keptAssistant);
		const firstKeptEntryId = (await harness.sessionManager.getEntries())[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			keptAssistant.usage.totalTokens,
			undefined,
			false,
		);

		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{
				role: "user",
				content: [{ type: "text", text: "kept user" }],
				timestamp: preCompactionTimestamp - 1000,
			},
			keptAssistant,
			{
				role: "user",
				content: [{ type: "text", text: "new prompt" }],
				timestamp: Date.now() - 500,
			},
			errorAssistant,
		];

		const runAutoCompactionSpy = stubRunAutoCompaction(harness.session);

		await checkCompaction(harness.session, errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction below the threshold or when disabled", async () => {
		const belowThresholdHarness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1000 } },
			models: [{ id: "faux-1", contextWindow: 200_000 }],
		});
		harnesses.push(belowThresholdHarness);
		const disabledHarness = await createHarness({
			settings: { compaction: { enabled: false } },
		});
		harnesses.push(disabledHarness);

		const belowThresholdSpy = stubRunAutoCompaction(belowThresholdHarness.session);
		const disabledSpy = stubRunAutoCompaction(disabledHarness.session);

		await checkCompaction(
			belowThresholdHarness.session,
			createAssistant(belowThresholdHarness, {
				stopReason: "stop",
				totalTokens: 1_000,
				timestamp: Date.now(),
			}),
		);
		await checkCompaction(
			disabledHarness.session,
			createAssistant(disabledHarness, {
				stopReason: "stop",
				totalTokens: 1_000_000,
				timestamp: Date.now(),
			}),
		);

		expect(belowThresholdSpy).not.toHaveBeenCalled();
		expect(disabledSpy).not.toHaveBeenCalled();
	});
});
