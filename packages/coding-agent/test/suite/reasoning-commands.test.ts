import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import reasoningExtension from "../../src/core/extensions/builtin/reasoning/index.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { getModelRuntime } from "../model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

/**
 * Behavior matrix for the capability-aware `/reasoning` and `/efforts` commands.
 *
 * Model classes come from `classifyReasoningCapability` (core/thinking-levels.ts) and are staged
 * here with real catalog-shaped `thinkingLevelMap` values, never model-id inference:
 * - none      -> `reasoning: false`
 * - always-on -> `{ off: null }`
 * - on-off    -> exactly one non-off level survives the map
 * - graded    -> several non-off levels (with and without xhigh/max)
 *
 * Every user-facing string asserted below is pinned copy from the work plan, not prose.
 */

type ThinkingLevelMap = NonNullable<Model<Api>["thinkingLevelMap"]>;

const GRADED_FULL_MAP: ThinkingLevelMap = { xhigh: "xhigh", max: "max" };
const GRADED_NO_XHIGH_MAP: ThinkingLevelMap = { xhigh: null, max: null };
const ON_OFF_MAP: ThinkingLevelMap = { minimal: null, low: null, medium: null, xhigh: null, max: null };
const ALWAYS_ON_MAP: ThinkingLevelMap = { off: null, xhigh: null, max: null };

interface CommandHarness {
	harness: Harness;
	notify: ReturnType<typeof vi.spyOn>;
	model: Model<string>;
	key: string;
}

describe("reasoning builtin extension (/reasoning + /efforts)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		vi.restoreAllMocks();
	});

	async function createReasoningHarness(options: {
		reasoning?: boolean;
		thinkingLevelMap?: ThinkingLevelMap;
		modelId?: string;
		settings?: Record<string, unknown>;
	}): Promise<CommandHarness> {
		const modelId = options.modelId ?? "faux-reasoner";
		const harness = await createHarness({
			models: [{ id: modelId, reasoning: options.reasoning ?? true }],
			settings: options.settings,
			// File-backed settings: the extension resolves remembered levels through its own
			// SettingsManager over ctx.agentDir, exactly as it does in a real session.
			fileSettings: true,
			extensionFactories: [reasoningExtension],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		if (options.thinkingLevelMap) {
			model.thinkingLevelMap = options.thinkingLevelMap;
		}
		const runner = harness.getExtensionRunner();
		return {
			harness,
			notify: vi.spyOn(runner.getUIContext(), "notify"),
			model,
			key: `${model.provider}/${model.id}`,
		};
	}

	function lastNotify(notify: ReturnType<typeof vi.spyOn>): [string, string | undefined] {
		const calls = notify.mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		const call = calls[calls.length - 1] as [string, string | undefined];
		return call;
	}

	async function runReasoningOnAfterRestart(harness: Harness, model: Model<string>): Promise<string> {
		const agentDir = join(harness.tempDir, "agent");
		const settingsManager = SettingsManager.create(harness.tempDir, agentDir);
		const agent = new Agent({
			getApiKey: () => "faux-key",
			streamFn: streamSimple,
			initialState: { model, systemPrompt: "You are a test assistant.", tools: [] },
		});
		const extensionsResult = await createTestExtensionsResult([reasoningExtension], harness.tempDir);
		const extensionRunnerRef = {};
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager,
			cwd: harness.tempDir,
			agentDir,
			modelRuntime: getModelRuntime(harness.modelRegistry),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			extensionRunnerRef,
		});
		try {
			session.setSessionThinkingLevel(settingsManager.getModelThinkingLevel(model.provider, model.id) ?? "medium");
			await session.bindExtensions({});
			await session.prompt("/reasoning on");
			await settingsManager.flush();
			return session.thinkingLevel;
		} finally {
			session.dispose();
		}
	}

	// =====================================================================
	// Command matrix: one row per model class, starting level and command line
	// =====================================================================

	interface CommandCase {
		name: string;
		given: Parameters<typeof createReasoningHarness>[0];
		start?: Parameters<Harness["session"]["setSessionThinkingLevel"]>[0];
		command: string;
		/** Level after the command; `unchanged` is the level the session held before it. Omitted: not asserted. */
		level?: string;
		/** The last notification; `<key>` stands for the model's `provider/id`. */
		notify: [message: string, type: "info" | "error"];
	}

	const FULL_EFFORTS = "minimal, low, medium, high, xhigh, max";
	const NO_XHIGH_EFFORTS = "minimal, low, medium, high";
	const REASONING_USAGE = "Usage: /reasoning [on|off]";
	const EFFORTS_USAGE = "Usage: /efforts [minimal|low|medium|high|xhigh|max]";
	const NOT_REASONING = "Model <key> does not support reasoning.";
	const ON_OFF_ONLY =
		"Reasoning effort is not configurable for <key>; this model supports on/off only. Use /reasoning on or /reasoning off.";

	const COMMAND_CASES: readonly CommandCase[] = [
		// /reasoning: status
		{
			name: "reports reasoning off for a graded model sitting at off",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "off",
			command: "/reasoning",
			notify: ["Reasoning: off.", "info"],
		},
		{
			name: "reports the active level for a graded model with reasoning on",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning",
			notify: ["Reasoning: on (high).", "info"],
		},
		{
			name: "reports reasoning off for a model that cannot reason at all",
			given: { reasoning: false },
			command: "/reasoning",
			notify: ["Reasoning: off.", "info"],
		},
		{
			name: "treats a whitespace-only /reasoning argument as the status form",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/reasoning    ",
			notify: ["Reasoning: on (medium).", "info"],
		},
		// /reasoning on
		{
			name: "falls back to the non-off global default when the model has no memory",
			given: { thinkingLevelMap: GRADED_FULL_MAP, settings: { defaultThinkingLevel: "low" } },
			start: "off",
			command: "/reasoning on",
			level: "low",
			notify: ["Reasoning: on (low).", "info"],
		},
		{
			name: "falls back to medium when neither memory nor a non-off default exists",
			given: { thinkingLevelMap: GRADED_FULL_MAP, settings: { defaultThinkingLevel: "off" } },
			start: "off",
			command: "/reasoning on",
			level: "medium",
			notify: ["Reasoning: on (medium).", "info"],
		},
		{
			name: "keeps the current level when /reasoning on runs while reasoning is already on",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning on",
			level: "high",
			notify: ["Reasoning: on (high).", "info"],
		},
		{
			name: "errors on /reasoning on for a non-reasoning model",
			given: { reasoning: false },
			command: "/reasoning on",
			level: "off",
			notify: [NOT_REASONING, "error"],
		},
		// /reasoning off
		{
			name: "turns reasoning off on a graded model",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning off",
			level: "off",
			notify: ["Reasoning: off.", "info"],
		},
		{
			name: "is idempotent for /reasoning off on a non-reasoning model",
			given: { reasoning: false },
			command: "/reasoning off",
			level: "off",
			notify: ["Reasoning: off.", "info"],
		},
		{
			name: "refuses /reasoning off on an always-on model",
			given: { thinkingLevelMap: ALWAYS_ON_MAP },
			command: "/reasoning off",
			level: "unchanged",
			notify: ["Reasoning cannot be disabled for <key>.", "error"],
		},
		// /reasoning: malformed arguments change nothing
		{
			name: "rejects an unknown /reasoning argument without changing state",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning maybe",
			level: "high",
			notify: [REASONING_USAGE, "error"],
		},
		{
			name: "rejects extra /reasoning arguments",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning on now",
			level: "high",
			notify: [REASONING_USAGE, "error"],
		},
		// Casing is not silently normalized: `ON` is a typo, and answering it with success would
		// teach users a grammar the completions never offer.
		{
			name: "rejects a case-shifted /reasoning argument",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/reasoning ON",
			level: "high",
			notify: [REASONING_USAGE, "error"],
		},
		// /efforts: status
		{
			name: "lists available efforts for a graded model with xhigh and max",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "high",
			command: "/efforts",
			notify: [`Reasoning effort: high. Available: ${FULL_EFFORTS}.`, "info"],
		},
		{
			name: "omits xhigh and max for a graded model that does not support them",
			given: { thinkingLevelMap: GRADED_NO_XHIGH_MAP },
			start: "high",
			command: "/efforts",
			notify: [`Reasoning effort: high. Available: ${NO_XHIGH_EFFORTS}.`, "info"],
		},
		{
			name: "reports effort off when a graded model has reasoning disabled",
			given: { thinkingLevelMap: GRADED_NO_XHIGH_MAP },
			start: "off",
			command: "/efforts",
			notify: [`Reasoning effort: off. Available: ${NO_XHIGH_EFFORTS}.`, "info"],
		},
		{
			name: "treats a whitespace-only effort argument as the status form",
			given: { thinkingLevelMap: GRADED_NO_XHIGH_MAP },
			start: "medium",
			command: "/efforts   ",
			notify: [`Reasoning effort: medium. Available: ${NO_XHIGH_EFFORTS}.`, "info"],
		},
		{
			name: "refuses /efforts status on an on/off-only model",
			given: { thinkingLevelMap: ON_OFF_MAP },
			command: "/efforts",
			notify: [ON_OFF_ONLY, "error"],
		},
		{
			name: "refuses /efforts status on a non-reasoning model",
			given: { reasoning: false },
			command: "/efforts",
			notify: [NOT_REASONING, "error"],
		},
		// /efforts <level>
		{
			name: "sets a supported effort on a graded model",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "off",
			command: "/efforts high",
			level: "high",
			notify: [`Reasoning effort: high. Available: ${FULL_EFFORTS}.`, "info"],
		},
		{
			name: "rejects an unsupported effort with the available list",
			given: { thinkingLevelMap: GRADED_NO_XHIGH_MAP },
			start: "medium",
			command: "/efforts xhigh",
			level: "medium",
			notify: [`Reasoning effort "xhigh" is not supported by <key>. Available: ${NO_XHIGH_EFFORTS}.`, "error"],
		},
		{
			name: "rejects an unsupported effort on an always-on model",
			given: { thinkingLevelMap: ALWAYS_ON_MAP },
			start: "medium",
			command: "/efforts max",
			level: "medium",
			notify: [`Reasoning effort "max" is not supported by <key>. Available: ${NO_XHIGH_EFFORTS}.`, "error"],
		},
		// `off` is not an effort: it is the on/off axis, owned by /reasoning.
		{
			name: "rejects the off pseudo-level and points at /reasoning off",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/efforts off",
			level: "medium",
			notify: [`Reasoning effort "off" is not supported by <key>. Available: ${FULL_EFFORTS}.`, "error"],
		},
		{
			name: "refuses /efforts <level> on an on/off-only model",
			given: { thinkingLevelMap: ON_OFF_MAP },
			start: "off",
			command: "/efforts high",
			level: "off",
			notify: [ON_OFF_ONLY, "error"],
		},
		{
			name: "refuses /efforts <level> on a non-reasoning model",
			given: { reasoning: false },
			command: "/efforts high",
			level: "off",
			notify: [NOT_REASONING, "error"],
		},
		// /efforts: malformed arguments change nothing
		{
			name: "rejects an unknown effort token with the usage line",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/efforts turbo",
			level: "medium",
			notify: [EFFORTS_USAGE, "error"],
		},
		{
			name: "rejects a case-shifted effort with the usage line",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/efforts HIGH",
			level: "medium",
			notify: [EFFORTS_USAGE, "error"],
		},
		{
			name: "rejects extra effort arguments with the usage line",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/efforts high extra-arg",
			level: "medium",
			notify: [EFFORTS_USAGE, "error"],
		},
		{
			name: "rejects a unicode effort argument with the usage line",
			given: { thinkingLevelMap: GRADED_FULL_MAP },
			start: "medium",
			command: "/efforts 高",
			level: "medium",
			notify: [EFFORTS_USAGE, "error"],
		},
	];

	for (const {
		name,
		given,
		start,
		command,
		level,
		notify: [message, type],
	} of COMMAND_CASES) {
		it(name, async () => {
			// given
			const { harness, notify, key } = await createReasoningHarness(given);
			if (start) harness.session.setSessionThinkingLevel(start);
			const before = harness.session.thinkingLevel;

			// when
			await harness.session.prompt(command);

			// then
			if (level) expect(harness.session.thinkingLevel).toBe(level === "unchanged" ? before : level);
			expect(lastNotify(notify)).toEqual([message.replace("<key>", key), type]);
		});
	}

	// =====================================================================
	// /reasoning on
	// =====================================================================

	it("restores the remembered per-model level with /reasoning on", async () => {
		// given
		const { harness, notify, model } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });
		harness.settingsManager.setModelThinkingLevel(model.provider, model.id, "xhigh");
		await harness.settingsManager.flush();
		harness.session.setSessionThinkingLevel("off");

		// when
		await harness.session.prompt("/reasoning on");

		// then
		expect(harness.session.thinkingLevel).toBe("xhigh");
		expect(lastNotify(notify)).toEqual(["Reasoning: on (xhigh).", "info"]);
	});

	it("returns to the same pre-off level with and without a restart", async () => {
		// given: continuous session
		const continuous = await createReasoningHarness({
			thinkingLevelMap: GRADED_FULL_MAP,
			settings: { defaultThinkingLevel: "minimal" },
		});
		await continuous.harness.session.bindExtensions({});
		await continuous.harness.session.prompt("/efforts high");
		await continuous.harness.session.prompt("/reasoning off");
		expect(continuous.harness.session.thinkingLevel).toBe("off");

		// when: no restart
		await continuous.harness.session.prompt("/reasoning on");
		const withoutRestart = continuous.harness.session.thinkingLevel;

		// given: same sequence, but discard extension state and reload settings from the same dir
		const restarted = await createReasoningHarness({
			thinkingLevelMap: GRADED_FULL_MAP,
			settings: { defaultThinkingLevel: "minimal" },
		});
		await restarted.harness.session.bindExtensions({});
		await restarted.harness.session.prompt("/efforts high");
		await restarted.harness.session.prompt("/reasoning off");
		await restarted.harness.settingsManager.flush();
		expect(restarted.harness.session.thinkingLevel).toBe("off");

		// when: fresh AgentSession, extension instance, and SettingsManager over the original agent directory
		const afterRestart = await runReasoningOnAfterRestart(restarted.harness, restarted.model);

		// then
		expect(withoutRestart).toBe("high");
		expect(afterRestart).toBe("high");
		expect(afterRestart).toBe(withoutRestart);
	});

	// senpi#2196: an endpoint-advertised model default outranks the global last-used level.
	it("prefers the model's non-off default over the global default when the model has no memory", async () => {
		// given
		const { harness, notify, model } = await createReasoningHarness({
			thinkingLevelMap: GRADED_FULL_MAP,
			settings: { defaultThinkingLevel: "high" },
		});
		model.defaultThinkingLevel = "low";
		harness.session.setSessionThinkingLevel("off");

		// when
		await harness.session.prompt("/reasoning on");

		// then
		expect(harness.session.thinkingLevel).toBe("low");
		expect(lastNotify(notify)).toEqual(["Reasoning: on (low).", "info"]);
	});

	it("clamps a stale restored level without rewriting the durable preference", async () => {
		// given
		// The on/off-only model supports [off, high]; a stale remembered "low" must clamp up to
		// "high" at apply time without rewriting storage, so catalog changes remain reversible.
		const { harness, notify, model } = await createReasoningHarness({ thinkingLevelMap: ON_OFF_MAP });
		harness.settingsManager.setModelLastOnThinkingLevel(model.provider, model.id, "low");
		await harness.settingsManager.flush();
		harness.session.setSessionThinkingLevel("off");

		// when
		await harness.session.prompt("/reasoning on");

		// then
		expect(harness.session.thinkingLevel).toBe("high");
		const reloaded = SettingsManager.create(harness.tempDir, join(harness.tempDir, "agent"));
		expect(reloaded.getModelLastOnThinkingLevel(model.provider, model.id)).toBe("low");
		expect(lastNotify(notify)).toEqual(["Reasoning: on (high).", "info"]);
	});

	// =====================================================================
	// /efforts <level>
	// =====================================================================

	it("sets xhigh when the model supports it", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });

		// when
		await harness.session.prompt("/efforts xhigh");

		// then
		expect(harness.session.thinkingLevel).toBe("xhigh");
	});

	it("persists the chosen effort as this model's remembered level", async () => {
		// given
		const { harness, model } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });

		// when
		await harness.session.prompt("/efforts high");

		// then
		await harness.settingsManager.flush();
		expect(harness.settingsManager.getModelThinkingLevel(model.provider, model.id)).toBe("high");
	});

	// =====================================================================
	// Completions + registration
	// =====================================================================

	it("offers on/off completions for /reasoning", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });
		await harness.session.bindExtensions({});
		const command = harness.getExtensionRunner().getCommand("reasoning");
		expect(command).toBeDefined();

		// when
		const completions = await command?.getArgumentCompletions?.("");

		// then
		expect(completions?.map((item) => item.value)).toEqual(["on", "off"]);
	});

	it("offers only supported effort completions", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_NO_XHIGH_MAP });
		// session_start is how the live model reaches the completion callback, exactly as at startup.
		await harness.session.bindExtensions({});
		const command = harness.getExtensionRunner().getCommand("efforts");
		expect(command).toBeDefined();

		// when
		const completions = await command?.getArgumentCompletions?.("");

		// then
		expect(completions?.map((item) => item.value)).toEqual(["minimal", "low", "medium", "high"]);
	});

	it("includes xhigh and max in completions only when the model supports them", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });
		await harness.session.bindExtensions({});
		const command = harness.getExtensionRunner().getCommand("efforts");

		// when
		const completions = await command?.getArgumentCompletions?.("");

		// then
		expect(completions?.map((item) => item.value)).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	it("filters effort completions by prefix", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });
		await harness.session.bindExtensions({});
		const command = harness.getExtensionRunner().getCommand("efforts");

		// when
		const completions = await command?.getArgumentCompletions?.("m");

		// then
		expect(completions?.map((item) => item.value)).toEqual(["minimal", "medium", "max"]);
	});

	it("does not register a /thinking alias", async () => {
		// given
		const { harness } = await createReasoningHarness({ thinkingLevelMap: GRADED_FULL_MAP });

		// when
		const thinking = harness.getExtensionRunner().getCommand("thinking");

		// then
		expect(thinking).toBeUndefined();
	});

	// =====================================================================
	// Stale state: capability must follow the CURRENT model
	// =====================================================================

	it("classifies the model that is active right now, not the session's first model", async () => {
		// given
		const harness = await createHarness({
			models: [
				{ id: "graded-model", reasoning: true },
				{ id: "plain-model", reasoning: false },
			],
			fileSettings: true,
			extensionFactories: [reasoningExtension],
		});
		harnesses.push(harness);
		const graded = harness.getModel("graded-model");
		const plain = harness.getModel("plain-model");
		expect(graded).toBeDefined();
		expect(plain).toBeDefined();
		graded!.thinkingLevelMap = GRADED_FULL_MAP;
		const notify = vi.spyOn(harness.getExtensionRunner().getUIContext(), "notify");
		await harness.session.prompt("/efforts high");
		expect(harness.session.thinkingLevel).toBe("high");

		// when
		await harness.session.setSessionModel(plain!);
		await harness.session.prompt("/efforts high");

		// then
		expect(lastNotify(notify)).toEqual([`Model ${plain!.provider}/plain-model does not support reasoning.`, "error"]);
	});
});
