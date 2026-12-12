import { join } from "node:path";
import { bindPermissionDecision } from "./permission-mode.ts";
import {
	Agent,
	type AgentOptions,
	type AgentMessage,
	createInternalAgentChannel,
	setDefaultStreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { SimpleStreamOptions, ThinkingSelection } from "@earendil-works/pi-ai";
import { type Api, type Message, type Model, modelsAreEqual, streamSimple } from "@earendil-works/pi-ai/compat";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession } from "./agent-session.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { AuthStorage } from "./auth-storage.ts";
import type { BrowserEngine } from "./browser-engine.ts";
import { estimateTokens } from "./compaction/compaction.ts";
import { createSessionCursorExecBridge } from "./cursor-exec-bridge-session.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { PromptSurface } from "./dynamic-prompt/types.ts";
import { ModelUsabilityBudgetError } from "./extensions/builtin/compaction/model-usability-budget.ts";
import { planResumeSlice } from "./extensions/builtin/compaction/resume-slice.ts";
import { type ServiceTier, supportsServiceTier } from "./extensions/builtin/service-tier.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { convertToLlmForTransport, TRANSPORT_IMAGE_BUDGET_BYTES } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import {
	defaultModelPerProvider,
	findInitialModel,
	getModelNarrowingPatterns,
	type InitialModelProvenance,
	resolveModelScope,
	resolveStoredModelReference,
} from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import { sessionAffinityStreamOptions } from "./session-affinity-key.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import {
	deriveSessionModelThinkingLevels,
	modelThinkingKey,
	type ThinkingLevelSource,
} from "./session-thinking-memory.ts";
import { SettingsManager } from "./settings-manager.ts";
import {
	canStartOn,
	isAutomaticPick,
	nextStartableModel,
	startupRefusalMessage,
	startupReplacementMessage,
} from "./startup-model-pick.ts";
import { clampThinkingSelection, getSupportedThinkingLevels } from "./thinking-levels.ts";
import { resumeReasoningBaseline } from "./reasoning-baseline.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
} from "./tools/index.ts";
import { serviceTierForProvider } from "./ultrafast-lanes.ts";
import { getBranchSelection, isVirtualModel } from "./virtual-models.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

import type { ToolRuntimeKind } from "../cli/tool-runtime.ts";
import { type ExecutionPipelineWitnessSink, resolveWitnessSink } from "./execution/pipeline-witness-sink.ts";

export interface CreateAgentSessionOptions {
	/**
	 * Makes each finished model step durable before the loop acts on it (hosted custody, C6 C.P3). Passed to the Agent
	 * this function builds; fused and split-local sessions leave it unset.
	 */
	commitStep?: AgentOptions["commitStep"];
	/**
	 * Where this session's execution-pipeline receipts go (S18b part 3): a sink outside the session, never a session entry.
	 * Unset: the file `SENPI_EXECUTION_PIPELINE_WITNESS` names (one JSON line per call), else no receipts.
	 */
	executionPipelineWitness?: ExecutionPipelineWitnessSink;
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;
	/** Legacy credential facade retained for SDK compatibility. */
	authStorage?: AuthStorage;
	/** Legacy model facade retained for SDK compatibility. */
	modelRegistry?: ModelRegistry;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Provenance for an explicitly supplied initial model. Omit to leave external SDK model selection untouched. */
	initialModelProvenance?: InitialModelProvenance;
	/** Internal: this model replaced an automatic startup pick that could not start (senpi#3333). */
	startupReplacement?: boolean;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Provenance for a pre-resolved CLI/scoped/legacy selector. */
	thinkingSelection?: ThinkingSelection;
	/** Explicit service tier for the initial model, such as a CLI model decorator. */
	serviceTier?: ServiceTier;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{
		model: Model<any>;
		thinkingLevel?: ThinkingLevel;
		thinkingSelection?: ThinkingSelection;
		serviceTier?: ServiceTier;
	}>;
	/** Favorite models for Ctrl+P cycling. */
	favoriteModels?: Array<{
		model: Model<any>;
		thinkingLevel?: ThinkingLevel;
		thinkingSelection?: ThinkingSelection;
		serviceTier?: ServiceTier;
	}>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write, grep)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, pi uses the resolved `defaultTools` setting for the initial
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write, grep). Eval-exposed tools are withheld from direct
	 * model calls when eval is registered. Extension/custom tools remain enabled unless
	 * `noTools` changes that default. When provided, only the listed tool names are
	 * enabled.
	 */
	tools?: string[];
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/**
	 * Settings manager. Default: SettingsManager.create(cwd, agentDir), which makes no trust decision: the project is
	 * untrusted unless one is saved for the folder, and the settings an untrusted project may not set (commands, shells,
	 * the session directory) are ignored. Pass a SettingsManager with projectTrusted: true to trust the project.
	 */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Generate a session title after the first successful turn. */
	autoTitleSessions?: boolean;
	/** Where this session's replies render; omitted means `SENPI_PROMPT_SURFACE` decides. */
	promptSurface?: PromptSurface;
	/** Browser engine this session's skills drive (`open_session.browserEngine`); omitted means none was chosen. */
	browserEngine?: BrowserEngine;
	/** Caller env for this session's tool subprocesses (`open_session.env`, senpi#4381); omitted means none. */
	sessionEnv?: Readonly<Record<string, string>>;
	/** The session's grants (`open_session.persona.grants`, senpi#7944); absent is unrestricted. See `ExtensionContext.session`. */
	grants?: readonly string[];
	/** Tool runtime for this session (senpi#3566); absent means `in-process`. */
	toolRuntime?: ToolRuntimeKind;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export {
	bootstrapRuntime,
	buildToolRegistry,
	type RuntimeBootstrap,
	type RuntimeBootstrapOptions,
	type ToolRegistryBuild,
	type ToolRegistryInput,
} from "./runtime/bootstrap.ts";
import { resolveToolSelection } from "./runtime/active-tools.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	createBashTool,
	// Tool factories (for custom cwd)
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
};

export function clampThinkingLevelToModel(
	level: ThinkingLevel | undefined,
	model: Model<any> | undefined,
): ThinkingLevel {
	if (!model?.reasoning) return "off";
	const requested = level ?? "off";
	const available = getSupportedThinkingLevels(model);
	if (available.includes(requested)) return requested;
	const ordered: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const requestedIndex = ordered.indexOf(requested);
	for (let index = requestedIndex - 1; index >= 0; index--) {
		const candidate = ordered[index];
		if (candidate !== undefined && available.includes(candidate)) return candidate;
	}
	for (let index = requestedIndex + 1; index < ordered.length; index++) {
		const candidate = ordered[index];
		if (candidate !== undefined && available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@earendil-works/pi-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: true }),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const authStorage = options.authStorage ?? options.modelRegistry?.authStorage ?? AuthStorage.create(authPath);
	const modelRuntime =
		options.modelRuntime ??
		options.modelRegistry?.modelRuntime ??
		(await ModelRuntime.create({ credentials: authStorage, modelsPath, agentDir }));
	const modelRegistry = options.modelRegistry ?? new ModelRegistry(modelRuntime, authStorage);

	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	modelRuntime.setSettingsManager(settingsManager);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));
	const scopedModels =
		options.scopedModels ??
		(await resolveModelScope(
			getModelNarrowingPatterns({ legacyEnabledPatterns: settingsManager.getEnabledModels() }),
			modelRuntime,
		));
	const favoriteModels =
		options.favoriteModels ?? (await resolveModelScope(settingsManager.getFavoriteModels() ?? [], modelRuntime));

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// Check if session has existing data to restore
	const existingSession = await sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0;
	const branch = await sessionManager.getBranch();
	const thinkingEntries = branch.filter((entry) => entry.type === "thinking_level_change");
	const hasThinkingEntry = thinkingEntries.length > 0;

	let model = options.model;
	let initialModelProvenance = options.initialModelProvenance;
	let initialResolvedThinkingLevel: ThinkingLevel | undefined;
	let initialThinkingSelection = options.thinkingSelection;
	let modelFallbackMessage: string | undefined;

	if (model) {
		const resolved = resolveStoredModelReference(model.provider, model.id, modelRuntime);
		if (resolved?.thinkingSelection) {
			model = resolved.model;
			initialResolvedThinkingLevel = resolved.thinkingLevel;
			initialThinkingSelection ??= resolved.thinkingSelection;
		}
	}

	// Assistant messages name the physical model that answered, so a virtual selection is only in
	// model_change entries. Every physical selection keeps the session context's restore rules
	// (fallback windows, explicit selections, legacy provider ids).
	const branchSelection = getBranchSelection(branch, (provider, modelId) => modelRuntime.getModel(provider, modelId));
	const branchSelectionModel =
		branchSelection && modelRuntime.getModel(branchSelection.provider, branchSelection.modelId);
	const sessionModel =
		branchSelectionModel && isVirtualModel(branchSelectionModel) ? branchSelection : existingSession.model;

	// If session has data, try to restore model from it
	if (!model && hasExistingSession && sessionModel) {
		// Keep the saved reference exactly, signed out or not; the first prompt asks for a login (senpi#4410).
		const restored = resolveStoredModelReference(sessionModel.provider, sessionModel.modelId, modelRuntime);
		if (restored) {
			model = restored.model;
			initialResolvedThinkingLevel = restored.thinkingLevel;
			initialThinkingSelection = restored.thinkingSelection;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${sessionModel.provider}/${sessionModel.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels,
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		initialModelProvenance = result.provenance;
		const selectedModel = model;
		const scopedSelection = selectedModel
			? scopedModels.find(
					(entry) => entry.model.provider === selectedModel.provider && entry.model.id === selectedModel.id,
				)
			: undefined;
		initialResolvedThinkingLevel = scopedSelection?.thinkingLevel ?? result.thinkingLevel;
		initialThinkingSelection = scopedSelection?.thinkingSelection ?? result.thinkingSelection;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel ?? initialResolvedThinkingLevel;
	let thinkingSelection =
		options.thinkingSelection ??
		(options.thinkingLevel !== undefined
			? { level: options.thinkingLevel, source: "explicit" as const }
			: undefined) ??
		initialThinkingSelection;
	let thinkingLevelSource: ThinkingLevelSource = "explicit";

	if (thinkingLevel === undefined && hasExistingSession && model) {
		const { provider, id } = model;
		const remembered = deriveSessionModelThinkingLevels(thinkingEntries)[modelThinkingKey(model)];
		if (remembered !== undefined) {
			thinkingLevel = remembered;
			thinkingSelection = thinkingEntries.findLast(
				(entry) => entry.provider === provider && entry.modelId === id && entry.thinkingLevel === remembered,
			)?.thinkingSelection;
			thinkingLevelSource = "session";
		} else if (
			sessionModel?.provider === provider &&
			sessionModel.modelId === id &&
			hasThinkingEntry &&
			thinkingEntries.every((entry) => entry.provider === undefined && entry.modelId === undefined)
		) {
			// Old journals did not tag thinking entries. Keep their projection for the saved model only.
			thinkingLevel = existingSession.thinkingLevel as ThinkingLevel;
			thinkingSelection = existingSession.thinkingSelection;
			thinkingLevelSource = "session";
		}
	}
	if (thinkingLevel === undefined && model) {
		const remembered = settingsManager.getModelThinkingLevel(model.provider, model.id);
		if (remembered !== undefined) {
			thinkingLevel = remembered;
			thinkingSelection = { level: remembered, source: "explicit" };
			thinkingLevelSource = "global";
		}
	}
	// A model-declared default (senpi#2196) outranks the global setting, which tracks the last level
	// chosen on any model; it is a default, not a user choice, so it carries no provenance.
	if (thinkingLevel === undefined && model?.defaultThinkingLevel !== undefined) {
		thinkingLevel = model.defaultThinkingLevel;
		thinkingLevelSource = "model-default";
	}
	let thinkingFromGlobalDefault = false;
	if (thinkingLevel === undefined) {
		thinkingLevelSource = "default";
		const configuredDefault = settingsManager.getDefaultThinkingLevel();
		if (configuredDefault !== undefined) {
			thinkingLevel = configuredDefault;
			thinkingSelection = { level: configuredDefault, source: "explicit" };
			thinkingFromGlobalDefault = true;
		} else {
			thinkingLevel = DEFAULT_THINKING_LEVEL;
		}
	}

	// Clamp to model capabilities without inventing provenance for a defaulted level.
	const requestedThinkingLevel = thinkingLevel;
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevelToModel(thinkingLevel, model);
	}
	if (thinkingLevel !== requestedThinkingLevel && thinkingLevelSource !== "default") thinkingLevelSource = "clamped";
	// senpi#2395: an explicit request the clamp changed keeps the requested level and the reason. The global
	// default is a default, not a request, so its clamp records no requested level and shows no warning.
	thinkingSelection = clampThinkingSelection(
		thinkingSelection,
		thinkingFromGlobalDefault ? thinkingLevel : requestedThinkingLevel,
		thinkingLevel,
		model,
	);

	const {
		defaultToolNames: sessionDefaultToolNames,
		allowedToolNames,
		excludedToolNames,
		initialActiveToolNames,
	} = resolveToolSelection(options, settingsManager.getDefaultTools());

	// oxlint-disable-next-line eslint/prefer-const -- a closure reads it; const would throw in the TDZ if that closure ran before the assignment, so the rewrite is reviewed separately
	let agent: Agent;
	const reasoningBaseline = existingSession.configurationUpdate
		? resumeReasoningBaseline(await sessionManager.getBranch())
		: undefined;

	// Read blockImages per request so a mid-session settings change takes effect.
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] =>
		convertToLlmForTransport(messages, {
			blockImages: settingsManager.getBlockImages(),
			budgetBytes: TRANSPORT_IMAGE_BUDGET_BYTES,
			alwaysKeepNewest: 1,
			maxHistoricalImages: settingsManager.getMaxHistoricalImages(),
		});

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const sessionGrants = options.grants;
	// The session (and its tool registry) is constructed after the Agent, so the Cursor exec
	// bridge and the request-tier resolver below reach it through this late-bound ref.
	const sessionRef: { current?: AgentSession } = {};

	// The `service_tier` a request carries when the caller did not pin one. The session's
	// effective tier is the single source: a `-fast` catalog variant, a scoped `:priority` pin, or
	// session fast mode all land here, so an SDK/embedded session honors the tier without the
	// interactive service-tier extension being loaded (its payload hook only fills a missing
	// field and stays consistent). A request for another model (title/branch summaries) falls
	// back to that model's own catalog tier. Only the OpenAI Responses family accepts the field.
	const resolveRequestServiceTier = (requestModel: Model<Api>): ServiceTier | undefined => {
		if (!supportsServiceTier(requestModel.api)) return undefined;
		const session = sessionRef.current;
		const activeModel = session?.model;
		if (session && activeModel && modelsAreEqual(activeModel, requestModel)) {
			return session.effectiveServiceTier;
		}
		return modelRuntime.getCompatibilityRequestConfig(requestModel).serviceTier;
	};

	const handleProviderStreamEvent: NonNullable<SimpleStreamOptions["onProviderStreamEvent"]> = async (data, model) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.isActive || !runner.hasHandlers("provider_stream_event")) return;
		await runner.emit({
			data,
			type: "provider_stream_event",
			provider: model.provider,
			api: model.api,
			model: model.id,
		});
	};

	const internalChannel = createInternalAgentChannel();
	agent = new Agent({
		internalChannel,
		onExecutionPipeline: resolveWitnessSink(options.executionPipelineWitness),
		...(options.commitStep ? { commitStep: options.commitStep } : {}),
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			thinkingSelection,
			reasoningBaseline,
			tools: [],
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options) => {
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			// SDKs treat timeout=0 as 0ms (immediate timeout), not "no timeout".
			// Use max int32 to effectively disable the timeout.
			const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
			const timeoutMs = options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
			const websocketConnectTimeoutMs =
				options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
			const headerRunner = extensionRunnerRef.current;
			// A provider-declared profile owns the transport retry budget: a disabled
			// providerRequest stage sends 0 so user retry.provider.* cannot hand it a
			// hidden second budget. Providers without a declared profile keep the
			// user's retry.provider.maxRetries transport knob exactly as before.
			const declaredPolicy = model.provider ? modelRuntime.getProvider(model.provider)?.retryPolicy : undefined;
			const profileMaxRetries =
				declaredPolicy === undefined
					? providerRetrySettings.maxRetries
					: declaredPolicy.providerRequest.enabled
						? declaredPolicy.providerRequest.maxRetries
						: 0;
			const serviceTier = serviceTierForProvider(
				model.provider,
				options?.serviceTier ?? resolveRequestServiceTier(model),
			);
			return modelRuntime.streamSimple(model, context, {
				...options,
				...sessionAffinityStreamOptions(model, options, settingsManager.getPromptCacheSessionAffinity(), agentDir),
				cwd,
				// The session's own policy reaches subprocess-backed providers (the Claude lane, senpi#7944).
				...(sessionGrants === undefined ? {} : { sessionGrants }),
				serviceTier,
				timeoutMs,
				websocketConnectTimeoutMs,
				maxRetries: options?.maxRetries ?? profileMaxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
				transformHeaders: async (requestHeaders) => {
					const headers = mergeProviderAttributionHeaders(
						model,
						sessionRef.current?.attributionPermitted() === true,
						options?.sessionId,
						requestHeaders,
					);
					return headerRunner?.isActive && headerRunner.hasHandlers("before_provider_headers")
						? headerRunner.emitBeforeProviderHeaders(headers ?? {})
						: (headers ?? {});
				},
			});
		},
		onPayload: async (payload, model, request) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.isActive || !runner.hasHandlers("before_provider_request")) {
				return payload;
			}
			return runner.emitBeforeProviderRequest(payload, undefined, request ?? { model });
		},
		onResponse: async (response, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.isActive || !runner.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		onProviderStreamEvent: handleProviderStreamEvent,
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.isActive) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		timeoutMs: settingsManager.getAgentStreamIdleTimeoutMs(),
		streamStartTimeoutMs: settingsManager.getAgentStreamStartTimeoutMs(),
		streamKeepAliveTimeoutMs: settingsManager.getAgentStreamKeepAliveTimeoutMs(),
		transportSilenceTimeoutMs: settingsManager.getAgentTransportSilenceTimeoutMs(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
		cursorExecHandlers: (runSignal: AbortSignal) => createSessionCursorExecBridge(sessionRef, () => agent, runSignal),
	});
	// Agent core accepts the field in AgentState but older constructors may not copy it
	// from initialState; assign the separately computed provenance explicitly.
	agent.state.thinkingSelection = thinkingSelection;

	// Restore messages if session has existing data
	if (hasExistingSession) {
		agent.state.messages = existingSession.messages;
	}

	const sessionStartEvent = initialModelProvenance
		? {
				...(options.sessionStartEvent ?? { type: "session_start" as const, reason: "startup" as const }),
				initialModelProvenance,
			}
		: options.sessionStartEvent;

	const session = await AgentSession.create({
		agent,
		internalChannel,
		serviceTier: options.serviceTier,
		sessionManager,
		settingsManager,
		cwd,
		agentDir,
		scopedModels,
		favoriteModels,
		resourceLoader,
		customTools: options.customTools,
		modelRuntime,
		modelRegistry,
		initialActiveToolNames,
		defaultToolNames: sessionDefaultToolNames,
		usesDefaultTools: options.tools === undefined && options.noTools === undefined,
		noBuiltinTools: options.noTools === "builtin",
		allowedToolNames,
		excludedToolNames,
		extensionRunnerRef,
		sessionStartEvent,
		autoTitleSessions: options.autoTitleSessions,
		promptSurface: options.promptSurface,
		browserEngine: options.browserEngine,
		sessionEnv: options.sessionEnv,
		grants: options.grants,
		initialThinkingLevelSource: thinkingLevelSource,
		...(options.toolRuntime !== undefined ? { toolRuntime: options.toolRuntime } : {}),
	});
	const liveContextTokens = hasExistingSession
		? existingSession.messages.reduce((total, message) => total + estimateTokens(message), 0)
		: 0;
	try {
		try {
			session.assertModelUsable(
				undefined,
				liveContextTokens,
				hasExistingSession ? { includeSpeculationLead: false, admission: "resume" } : { admission: "start" },
			);
		} catch (error) {
			if (
				!hasExistingSession ||
				!(error instanceof ModelUsabilityBudgetError) ||
				!(session.settingsManager.getCompactionEnabled() || session.hasCompactionOwner())
			) {
				throw error;
			}
			if (error.projection.liveContextTokens > error.projection.contextWindow) {
				const plan = planResumeSlice({
					entries: await session.sessionManager.getBranch(),
					projection: error.projection,
				});
				if (!plan) throw error;
				await session.applyResumeSlice(plan);
			} else {
				session.admitResumeCompactionRequired(error.projection);
			}
		}
	} catch (error) {
		// An automatic pick that cannot start moves to the next one that can (senpi#3333). The
		// candidates are measured against this session's prompt and tools before it is released.
		const refused = error instanceof ModelUsabilityBudgetError ? error.projection : undefined;
		const replacement =
			refused &&
			model &&
			!hasExistingSession &&
			options.model === undefined &&
			isAutomaticPick(initialModelProvenance)
				? nextStartableModel(
						modelRuntime.getAvailableSnapshot(),
						model,
						(candidate) => canStartOn(session, candidate),
						defaultModelPerProvider,
						modelRuntime,
					)
				: undefined;
		// A refused startup returns no session to its caller, so nothing else would ever
		// release what the constructed session holds (its shared fallback breaker, writer).
		session.dispose();
		if (refused && replacement) {
			const retried = await createAgentSession({
				...options,
				model: replacement,
				initialModelProvenance,
				startupReplacement: true,
			});
			const note = startupReplacementMessage(replacement, refused);
			return {
				...retried,
				modelFallbackMessage: retried.modelFallbackMessage ? `${retried.modelFallbackMessage}. ${note}` : note,
			};
		}
		if (refused && error instanceof Error && refused.admission === "start") {
			error.message = `${error.message}\n${startupRefusalMessage(
				refused,
				(isAutomaticPick(initialModelProvenance) && options.model === undefined) ||
					options.startupReplacement === true,
			)}`;
		}
		throw error;
	}
	// Write the startup selection only after admission, including the initial level for older sessions.
	if (!hasExistingSession && model) {
		sessionManager.appendModelChange(model.provider, model.id);
	}
	if (!hasExistingSession || !hasThinkingEntry) {
		sessionManager.appendThinkingLevelChange(thinkingLevel, thinkingSelection, undefined, model);
	}
	sessionRef.current = session;
	bindPermissionDecision(session);
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
