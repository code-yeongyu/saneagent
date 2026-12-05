import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model, ThinkingSelection } from "@earendil-works/pi-ai";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AuthStorage } from "./auth-storage.ts";
import type { HostMcpRegistry } from "./extensions/builtin/mcp/host-registry.ts";
import type { ServiceTier } from "./extensions/builtin/service-tier.ts";
import type { SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { drainPendingProviderRegistrations } from "./extensions/loader.ts";
import { ModelRegistry } from "./model-registry.ts";
import { ModelRuntime } from "./model-runtime.ts";
import {
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	type ResourceLoader,
	type ResourceLoaderReloadOptions,
} from "./resource-loader.ts";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "./sdk.ts";
import type { SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import { joinStartupBranches } from "./startup-branch-join.ts";

/**
 * Non-fatal issues collected while creating services or sessions.
 *
 * Runtime creation returns diagnostics to the caller instead of printing or
 * exiting. The app layer decides whether warnings should be shown and whether
 * errors should abort startup.
 */
export interface AgentSessionRuntimeDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
	/** Machine-readable cause, for callers that act on one specific failure (senpi#2906). */
	code?: "model_unresolved";
}

/**
 * Inputs for creating cwd-bound runtime services.
 *
 * These services are recreated whenever the effective session cwd changes.
 * CLI-provided resource paths should be resolved to absolute paths before they
 * reach this function, so later cwd switches do not reinterpret them.
 */
export interface CreateAgentSessionServicesOptions {
	cwd: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
	modelRuntime?: ModelRuntime;
	mcpRegistry?: HostMcpRegistry;
	modelRuntimeSignal?: AbortSignal | (() => AbortSignal);
	extensionFlagValues?: Map<string, boolean | string>;
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
	resourceLoaderReloadOptions?: ResourceLoaderReloadOptions;
	/** When set, finish loading resources and applying typed flags before starting the model runtime. */
	beforeModelRuntime?: (resourceLoader: ResourceLoader, settingsManager: SettingsManager) => Promise<void>;
}

/**
 * Inputs for creating an AgentSession from already-created services.
 *
 * Use this after services exist and any cwd-bound model/tool/session options
 * have been resolved against those services.
 */
export interface CreateAgentSessionFromServicesOptions {
	services: AgentSessionServices;
	/** The session's execution-pipeline receipt sink (see `CreateAgentSessionOptions.executionPipelineWitness`). */
	executionPipelineWitness?: CreateAgentSessionOptions["executionPipelineWitness"];
	/** The hosted step commit (see `CreateAgentSessionOptions.commitStep`); unset outside hosted custody. */
	commitStep?: CreateAgentSessionOptions["commitStep"];
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	model?: Model<any>;
	initialModelProvenance?: CreateAgentSessionOptions["initialModelProvenance"];
	thinkingLevel?: ThinkingLevel;
	thinkingSelection?: ThinkingSelection;
	serviceTier?: ServiceTier;
	scopedModels?: Array<{
		model: Model<any>;
		thinkingLevel?: ThinkingLevel;
		thinkingSelection?: ThinkingSelection;
		serviceTier?: ServiceTier;
	}>;
	favoriteModels?: Array<{
		model: Model<any>;
		thinkingLevel?: ThinkingLevel;
		thinkingSelection?: ThinkingSelection;
		serviceTier?: ServiceTier;
	}>;
	tools?: string[];
	excludeTools?: CreateAgentSessionOptions["excludeTools"];
	noTools?: CreateAgentSessionOptions["noTools"];
	customTools?: ToolDefinition[];
	autoTitleSessions?: boolean;
	promptSurface?: CreateAgentSessionOptions["promptSurface"];
	browserEngine?: CreateAgentSessionOptions["browserEngine"];
	sessionEnv?: CreateAgentSessionOptions["sessionEnv"];
	grants?: CreateAgentSessionOptions["grants"];
	toolRuntime?: CreateAgentSessionOptions["toolRuntime"];
}

/**
 * Coherent cwd-bound runtime services for one effective session cwd.
 *
 * This is infrastructure only. The AgentSession itself is created separately so
 * session options can be resolved against these services first.
 */
export interface AgentSessionServices {
	cwd: string;
	agentDir: string;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	modelRuntime: ModelRuntime;
	settingsManager: SettingsManager;
	resourceLoader: ResourceLoader;
	diagnostics: AgentSessionRuntimeDiagnostic[];
	/**
	 * Settles once the background network catalog refresh of a runtime built for this session has
	 * published. Absent for a shared runtime, which its host refreshes.
	 */
	catalogRefresh?: Promise<void>;
}

function applyExtensionFlagValues(
	resourceLoader: ResourceLoader,
	extensionFlagValues: Map<string, boolean | string> | undefined,
): AgentSessionRuntimeDiagnostic[] {
	if (!extensionFlagValues) {
		return [];
	}

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const extensionsResult = resourceLoader.getExtensions();
	const registeredFlags = new Map<string, { type: "boolean" | "string" }>();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) {
			if (!registeredFlags.has(name)) {
				registeredFlags.set(name, { type: flag.type });
			}
		}
	}

	const unknownFlags: string[] = [];
	for (const [name, value] of extensionFlagValues) {
		const flag = registeredFlags.get(name);
		if (!flag) {
			unknownFlags.push(name);
			continue;
		}
		if (flag.type === "boolean") {
			extensionsResult.runtime.flagValues.set(name, true);
			continue;
		}
		if (typeof value === "string") {
			extensionsResult.runtime.flagValues.set(name, value);
			continue;
		}
		diagnostics.push({
			type: "error",
			message: `Extension flag "--${name}" requires a value`,
		});
	}

	if (unknownFlags.length > 0) {
		diagnostics.push({
			type: "error",
			message: `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.map((name) => `--${name}`).join(", ")}`,
		});
	}

	return diagnostics;
}

/**
 * Create cwd-bound runtime services.
 *
 * Returns services plus diagnostics. It does not create an AgentSession.
 */
export async function createAgentSessionServices(
	options: CreateAgentSessionServicesOptions,
): Promise<AgentSessionServices> {
	const cwd = resolvePath(options.cwd);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir();
	// A shared runtime's providers register into its own store: read that one, as a session that
	// builds its runtime does (senpi#3434).
	const authStorage = options.modelRuntime?.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const createModelRuntime = () =>
		options.modelRuntime !== undefined
			? Promise.resolve(options.modelRuntime)
			: ModelRuntime.create({
					credentials: authStorage,
					authPath: join(agentDir, "auth.json"),
					agentDir,
					modelsPath: join(agentDir, "models.json"),
					signal:
						typeof options.modelRuntimeSignal === "function"
							? options.modelRuntimeSignal()
							: options.modelRuntimeSignal,
				});
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		...(options.resourceLoaderOptions ?? {}),
		cwd,
		agentDir,
		settingsManager,
		mcpRegistry: options.mcpRegistry,
	});
	const loadResources = async () => {
		await resourceLoader.reload(options.resourceLoaderReloadOptions);
		if (options.beforeModelRuntime) {
			const diagnostics = applyExtensionFlagValues(resourceLoader, options.extensionFlagValues);
			await options.beforeModelRuntime(resourceLoader, settingsManager);
			return diagnostics;
		}
	};
	// Only launches that need input validation serialize the two startup branches.
	const start = async () => {
		if (!options.beforeModelRuntime) return joinStartupBranches(createModelRuntime(), loadResources());
		const secondary = await loadResources();
		return { primary: await createModelRuntime(), secondary };
	};
	const { primary: modelRuntime, secondary: flagDiagnostics } = await start();
	const modelRegistry = new ModelRegistry(modelRuntime, authStorage);
	modelRuntime.setSettingsManager(settingsManager);

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const extensionsResult = resourceLoader.getExtensions();
	const registeredProviders = new Set<string>();
	// Replay registrations queued during extension loading in original call order
	// so last-registration-wins holds across mixed legacy/native registrations.
	for (const registration of drainPendingProviderRegistrations(extensionsResult.runtime)) {
		try {
			if (registration.kind === "config") {
				void modelRuntime.registerProvider(registration.name, registration.config, {
					refresh: false,
					extensionPath: registration.extensionPath,
				});
				registeredProviders.add(registration.name);
			} else {
				void modelRuntime.registerNativeProvider(registration.provider, {
					refresh: false,
					extensionPath: registration.extensionPath,
				});
				registeredProviders.add(registration.provider.id);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			diagnostics.push({
				type: "error",
				message: `Extension "${registration.extensionPath}" error: ${message}`,
			});
		}
	}
	// A runtime built for this session refreshes everything it has, which is what
	// it just composed. A runtime shared across a host's sessions already holds
	// every provider earlier opens refreshed, so this open recomposes only what
	// it added - an unscoped refresh there rebuilt every provider on every open,
	// serialized on the one instance (senpi#1844). A models.json edited while the
	// host had no open session (so no config-reload watcher saw it) is read here,
	// and only then is every provider rebuilt (senpi#7645).
	let catalogRefresh: Promise<void> | undefined;
	if (options.modelRuntime === undefined) {
		await modelRuntime.refresh({ allowNetwork: false });
		catalogRefresh = modelRuntime.startBackgroundCatalogRefresh();
	} else if (await modelRuntime.refreshIfConfigChanged({ allowNetwork: false })) {
		// The full rebuild composed this open's registrations too.
	} else if (registeredProviders.size > 0) {
		await modelRuntime.refresh({ allowNetwork: false, providers: [...registeredProviders] });
	}
	for (const { definition, extensionPath } of extensionsResult.runtime.pendingVirtualModelRegistrations) {
		try {
			modelRuntime.registerVirtualModel(definition);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			diagnostics.push({
				type: "error",
				message: `Extension "${extensionPath}" error: ${message}`,
			});
		}
	}
	extensionsResult.runtime.pendingVirtualModelRegistrations = [];
	diagnostics.push(...(flagDiagnostics ?? applyExtensionFlagValues(resourceLoader, options.extensionFlagValues)));

	return {
		cwd,
		agentDir,
		authStorage,
		modelRegistry,
		modelRuntime,
		settingsManager,
		resourceLoader,
		diagnostics,
		...(catalogRefresh ? { catalogRefresh } : {}),
	};
}

/**
 * Create an AgentSession from previously created services.
 *
 * This keeps session creation separate from service creation so callers can
 * resolve model, thinking, tools, and other session inputs against the target
 * cwd before constructing the session.
 */
export async function createAgentSessionFromServices(
	options: CreateAgentSessionFromServicesOptions,
): Promise<CreateAgentSessionResult> {
	return createAgentSession({
		...(options.commitStep ? { commitStep: options.commitStep } : {}),
		cwd: options.services.cwd,
		agentDir: options.services.agentDir,
		modelRuntime: options.services.modelRuntime,
		modelRegistry: options.services.modelRegistry,
		authStorage: options.services.authStorage,
		settingsManager: options.services.settingsManager,
		resourceLoader: options.services.resourceLoader,
		sessionManager: options.sessionManager,
		model: options.model,
		initialModelProvenance: options.initialModelProvenance,
		thinkingLevel: options.thinkingLevel,
		thinkingSelection: options.thinkingSelection,
		serviceTier: options.serviceTier,
		scopedModels: options.scopedModels,
		favoriteModels: options.favoriteModels,
		tools: options.tools,
		excludeTools: options.excludeTools,
		noTools: options.noTools,
		customTools: options.customTools,
		sessionStartEvent: options.sessionStartEvent,
		autoTitleSessions: options.autoTitleSessions,
		promptSurface: options.promptSurface,
		browserEngine: options.browserEngine,
		sessionEnv: options.sessionEnv,
		grants: options.grants,
		executionPipelineWitness: options.executionPipelineWitness,
		...(options.toolRuntime !== undefined ? { toolRuntime: options.toolRuntime } : {}),
	});
}
