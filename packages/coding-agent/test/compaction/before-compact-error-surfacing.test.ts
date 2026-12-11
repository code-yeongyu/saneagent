import {
	type FauxProviderRegistration,
	fauxAssistantMessage,
	fauxThinking,
	registerFauxProvider,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { type CompactionPreparation, DEFAULT_COMPACTION_SETTINGS } from "../../src/core/compaction/index.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "../../src/core/extensions/index.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import type { HistoryReducer } from "../../src/core/session-history-reduce.ts";
import { reduceEntries } from "../helpers/reduce-entries.ts";

type Registration = FauxProviderRegistration;

const registrations: Registration[] = [];

afterEach(() => {
	for (const registration of registrations.splice(0)) {
		registration.unregister();
	}
});

interface Harness {
	beforeCompact: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
	registration: Registration;
	notifications: Array<{ message: string; level: string | undefined }>;
	ctx: ExtensionContext;
}

function createHarness(options?: { withAuth?: boolean }): Harness {
	const withAuth = options?.withAuth ?? true;
	const registration = registerFauxProvider();
	registrations.push(registration);
	const model = registration.getModel();
	const authStorage = AuthStorage.inMemory();
	if (withAuth) {
		authStorage.setRuntimeApiKey(model.provider, "faux-key");
	}
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		...(withAuth ? { apiKey: "faux-key" } : {}),
		api: registration.api,
		models: registration.models.map((registeredModel) => ({
			id: registeredModel.id,
			name: registeredModel.name,
			api: registeredModel.api,
			reasoning: registeredModel.reasoning,
			input: registeredModel.input,
			cost: registeredModel.cost,
			contextWindow: registeredModel.contextWindow,
			maxTokens: registeredModel.maxTokens,
			baseUrl: registeredModel.baseUrl,
		})),
	});

	let beforeCompact: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult> | undefined;
	const api = Object.assign(Object.create(null), {
		on: (event: string, handler: unknown) => {
			if (event === "session_before_compact") {
				beforeCompact = handler as ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
			}
		},
		appendEntry: vi.fn(),
		getActiveTools: () => [],
		getAllTools: () => [],
		getThinkingLevel: () => "off" as const,
		events: { emit: vi.fn() },
		sendMessage: vi.fn(),
	}) as ExtensionAPI;
	compactionExtension(api);
	if (!beforeCompact) throw new Error("session_before_compact handler was not registered");

	const notifications: Array<{ message: string; level: string | undefined }> = [];
	const ctx = {
		hasUI: false,
		mode: "print",
		ui: Object.assign(Object.create(null), {
			notify: (message: string, level?: string) => {
				notifications.push({ message, level });
			},
		}) as ExtensionContext["ui"],
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "session-test",
			getEntries: () => [],
			getBranch: () => [],
			reduceHistory: (reducer: HistoryReducer<unknown>) => reduceEntries([], reducer),
			isProjectTrusted: () => true,
		} as unknown as ExtensionContext["sessionManager"],
		modelRegistry,
		model,
		serviceTier: undefined,
		isIdle: () => true,
		signal: undefined,
		abort: vi.fn(),
		hasPendingMessages: () => false,
		shutdown: vi.fn(),
		getContextUsage: () => ({ tokens: 50_000, contextWindow: model.contextWindow, percent: 25 }),
		getCompactionSettings: () => DEFAULT_COMPACTION_SETTINGS,
		compact: vi.fn(),
		getMessageRevision: () => 1,
		applyCompaction: async () => ({ applied: false, reason: "rejected" }),
		beginCompaction: () => undefined,
		endCompaction: vi.fn(),
		getSystemPrompt: () => "TEST AGENT SYSTEM PROMPT",
	} as unknown as ExtensionContext;

	return { beforeCompact, registration, notifications, ctx };
}

function createPreparation(): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-entry",
		messagesToSummarize: [
			{ role: "user", content: [{ type: "text", text: "please fix the bug" }], timestamp: Date.now() },
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 90_000,
		fileOps: { read: new Set(), edited: new Set(), written: new Set() },
		settings: DEFAULT_COMPACTION_SETTINGS,
	};
}

function createEvent(options?: { signal?: AbortSignal }): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		reason: "manual",
		willRetry: false,
		requestId: "manual-compact-1",
		preparation: createPreparation(),
		branchEntries: [],
		signal: options?.signal ?? new AbortController().signal,
	};
}

describe("session_before_compact error surfacing", () => {
	it("cancels with a structured reason (no duplicate toast) when summarization fails", async () => {
		// Given
		const harness = createHarness();
		harness.registration.setResponses([
			// A refusal: it stays unauthorized for the deterministic fallback, so the
			// provider detail is what reaches the cancel reason (issue #1741).
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "faux: request blocked by provider policy",
				stopDetails: { type: "refusal" },
			}),
		]);

		// When
		const result = await harness.beforeCompact(createEvent(), harness.ctx);

		// Then: the real provider error is threaded into the cancel reason so core
		// can surface it via compaction_end.errorMessage. The ctx.ui.notify path is
		// intentionally removed to avoid double surfacing while the compaction
		// status indicator is animating (plan §1 Q3).
		expect(result?.cancel).toBe(true);
		expect(result?.reason ?? "").toContain("request blocked by provider policy");
		expect(harness.notifications).toHaveLength(0);
	});

	it("returns the generated compaction with the agent system prompt on the request", async () => {
		// Given
		const harness = createHarness();
		harness.registration.setResponses([fauxAssistantMessage("manual summary")]);

		// When
		const result = await harness.beforeCompact(createEvent(), harness.ctx);

		// Then
		expect(result && "compaction" in result ? result.compaction?.summary : undefined).toBe("manual summary");
		expect(harness.notifications).toHaveLength(0);
		const call = harness.registration.getCallLog()[0];
		expect(call?.context.systemPrompt).toBe("TEST AGENT SYSTEM PROMPT");
	});

	it("cancels with a boundary diagnosis when empty-summary recovery has no retained branch", async () => {
		// Given: the model spends the whole output budget on thinking (adaptive
		// reasoning models do this without being asked) and the stream ends at
		// the token cap with zero text content.
		const harness = createHarness();
		harness.registration.setResponses([
			fauxAssistantMessage([fauxThinking("token budget consumed by thinking")], { stopReason: "length" }),
		]);

		// When
		const result = await harness.beforeCompact(createEvent(), harness.ctx);

		// Then: this classified failure enters deterministic recovery, but the
		// deliberately boundary-less fixture cannot retain a safe suffix.
		expect(result?.cancel).toBe(true);
		expect(JSON.parse(result?.reason?.split("\n")[1] ?? "{}")).toEqual({
			rejectionReason: "missing-preparation-boundary",
			contextWindow: 128_000,
			reserveTokens: 16_384,
			budgetTokens: 111_616,
			budgetExceeded: false,
			candidatesChecked: 0,
			rejectionCounts: {},
		});
	});

	it("cancels with the credential error when summarization auth is unavailable", async () => {
		// Given
		const harness = createHarness({ withAuth: false });
		harness.registration.setResponses([fauxAssistantMessage("never reached")]);

		// When
		const result = await harness.beforeCompact(createEvent(), harness.ctx);

		// Then
		expect(result?.cancel).toBe(true);
		expect(result?.reason ?? "").toContain("credentials unavailable");
	});

	it("stands down without a cancel when the compaction signal is already aborted", async () => {
		// Given
		const harness = createHarness();
		harness.registration.setResponses([fauxAssistantMessage("never used")]);
		const controller = new AbortController();
		controller.abort();

		// When
		const result = await harness.beforeCompact(createEvent({ signal: controller.signal }), harness.ctx);

		// Then: no cancel result means core's own aborted classification renders
		// the plain "Compaction cancelled", and no session_compact accepted:false
		// is emitted, so an abort never counts as a circuit-breaker failure
		// (issue #886).
		expect(result).toBeUndefined();
	});
});
