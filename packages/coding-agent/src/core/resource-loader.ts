import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectCapabilities, getTerminalColorMode, type TerminalColorMode } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME, findNodePackageDir, getAgentDir, getPackageDir, isBunBinary } from "../config.ts";
import { loadThemeFromPath, type Theme } from "../modes/interactive/theme/theme.ts";
import { resolveInstallPath } from "../runtime-snapshot/marker.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { GENERATED_SHIM_BANNER, generatedShimTarget } from "./generated-shim-banner.ts";
import { listTrustGatedProjectContent } from "./trust-gated-content.ts";

export type { ResourceCollision, ResourceDiagnostic } from "./diagnostics.ts";
export { loadProjectContextFiles };

import { canonicalizePath, isLocalPath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { requiredInternalBuiltins, selectActiveBuiltinIds } from "./builtin-extension-selection.ts";
import { bundledBuiltinExtensions } from "./bundled-resources.ts";
import { type ContextFile, loadProjectContextFiles } from "./context-files.ts";
import { createEventBus, type EventBus } from "./event-bus.ts";
import {
	type BuiltinExtensionFactory,
	builtinExtensions,
	globalDefaultExtensionIds,
} from "./extensions/builtin/index.ts";
import type { HostMcpRegistry } from "./extensions/builtin/mcp/host-registry.ts";
import {
	type GlobalDefaultExtensionId,
	getGlobalDefaultExtensionShimPath,
	namesBuiltin,
	resolveGeneratedDefaultExtensionFactory,
} from "./extensions/generated-default-shim.ts";
import { createMcpExtension } from "./extensions/builtin/mcp/index.ts";
import { McpService } from "./extensions/builtin/mcp/service.ts";
import {
	createExtensionRuntime,
	type ExtensionFactoryResolver,
	loadExtensionFromFactory,
	loadExtensions,
} from "./extensions/loader.ts";
import type {
	Extension,
	ExtensionFactory,
	ExtensionPlacement,
	ExtensionRuntime,
	ExtensionSessionProfile,
	InlineExtension,
	LoadExtensionsResult,
	LoadedHookSources,
	SessionContext,
	SessionKind,
} from "./extensions/types.ts";
import { EMPTY_SESSION_CONTEXT } from "./extensions/types.ts";
import { dedupePathsByPackageIdentity, findNearestPackageIdentity } from "./package-identity.ts";
import {
	DefaultPackageManager,
	type PathMetadata,
	type ResolvedPaths,
	type ResolvedResource,
} from "./package-manager.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { loadPromptTemplates } from "./prompt-templates.ts";
import { memoizeResolvedPaths, resolvedPathsMemoKey } from "./resolved-paths-memo.ts";
import { unsupportedExtensionWarning } from "./extensions/extension-source.ts";
import { SettingsManager } from "./settings-manager.ts";
import type { SkillProvenance } from "./skill-access.ts";
import { allowedSkills, narrowSkillAllowList } from "./skill-allow-list.ts";
import type { Skill } from "./skills.ts";
import { ignoredSkillDiagnostics, loadSkills } from "./skills.ts";
import { untrustedProjectSkillDiagnostics } from "./untrusted-project-skills.ts";
import { warnIfLargeSkillCatalog } from "./skills-prompt.ts";
import {
	BUILTIN_PATH_PREFIX,
	createSourceInfo,
	getSyntheticPathSource,
	isSyntheticPath,
	type SourceInfo,
} from "./source-info.ts";
import { resetTimings, time } from "./timings.ts";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: PathMetadata }>;
	themePaths?: Array<{ path: string; metadata: PathMetadata }>;
	hookPaths?: Array<{ path: string; metadata: PathMetadata }>;
	/** Narrows the listed skills to these names (`ResourcesDiscoverResult.skillAllowList`). */
	skillAllowList?: readonly string[];
}

export interface ResourceLoaderReloadOptions {
	resolveProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>;
	/**
	 * Asks for the trust decision a session needs once its implicit trust lapses (`needsProjectTrustDecision`): kept by
	 * the loader and run on every later load that finds the decision still needed, whoever starts that load.
	 */
	resolveLapsedProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>;
	/**
	 * The SettingsManager the caller already reloaded immediately before this call.
	 * The reload is skipped only when it is the very manager this loader owns, so a
	 * caller holding a different manager (SDK callers may supply either
	 * independently) can never suppress a reload it still needed. Ignored while
	 * project trust is being resolved: that path must re-read settings after the
	 * trust flip so project-scoped values are never stale.
	 */
	settingsAlreadyReloadedFor?: SettingsManager;
}

const HOST_PROVIDED_EXTENSION_PACKAGES = new Set([
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@mariozechner/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@sinclair/typebox",
	"typebox",
]);

function collectExtensionPackageWarnings(
	extensionPaths: string[],
	metadataByPath: Map<string, PathMetadata>,
): Array<{ path: string; warning: string }> {
	const warnings: Array<{ path: string; warning: string }> = [];
	const packageRoots = new Set(
		extensionPaths
			.map((extensionPath) => metadataByPath.get(extensionPath)?.packageRoot)
			.filter((packageRoot): packageRoot is string => packageRoot !== undefined),
	);
	for (const packageRoot of packageRoots) {
		const packageJsonPath = join(packageRoot, "package.json");
		if (!existsSync(packageJsonPath)) continue;
		const manifest = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as { dependencies?: unknown };
		if (
			typeof manifest.dependencies !== "object" ||
			manifest.dependencies === null ||
			Array.isArray(manifest.dependencies)
		) {
			continue;
		}
		const hostDependencies = Object.keys(manifest.dependencies)
			.filter((name) => HOST_PROVIDED_EXTENSION_PACKAGES.has(name))
			.sort();
		if (hostDependencies.length === 0) continue;
		warnings.push({
			path: packageJsonPath,
			warning: `Host-provided extension packages must be declared in peerDependencies with a "*" range, not dependencies: ${hostDependencies.join(", ")}. Installed copies can bypass the extension loader and create duplicate runtime modules.`,
		});
	}
	return warnings;
}

function mergeExtensionWarnings(
	result: LoadExtensionsResult,
	warnings: Array<{ path: string; warning: string }>,
): void {
	result.warnings = [
		...new Map([...(result.warnings ?? []), ...warnings].map((warning) => [warning.path, warning])).values(),
	];
}

type BuiltinExtension = Exclude<InlineExtension, ExtensionFactory>;

/** Built-in extensions supply the code of `builtin:<name>` extension paths (see `InlineExtension`). */
export function isBuiltinExtension(input: InlineExtension): input is BuiltinExtension {
	return typeof input !== "function" && input.builtin === true;
}

/**
 * Leave out replaceable extensions (see `InlineExtension`) that share a tool, command, or flag name
 * with another extension. For example, a third-party MCP extension that registers `/mcp` replaces
 * the built-in MCP extension instead of both connecting the same servers.
 */
function omitReplacedExtensions(
	extensions: Extension[],
	warnings?: Array<{ path: string; warning: string }>,
): Extension[] {
	const names = (extension: Extension) => [
		...[...extension.tools.keys()].map((name) => `tool:${name}`),
		...[...extension.commands.keys()].map((name) => `command:${name}`),
		...[...extension.flags.keys()].map((name) => `flag:${name}`),
	];
	const taken = new Map(
		extensions
			.filter((extension) => !extension.replaceable)
			.flatMap((extension) => names(extension).map((name) => [name, extension] as const)),
	);
	return extensions.filter((extension) => {
		if (!extension.replaceable) return true;
		const replacement = names(extension)
			.map((name) => ({ name, extension: taken.get(name) }))
			.find((value): value is { name: string; extension: Extension } => value.extension !== undefined);
		if (!replacement) return true;
		if (extension.path.startsWith(BUILTIN_PATH_PREFIX)) {
			const builtinName = extension.path.slice(BUILTIN_PATH_PREFIX.length);
			const [kind, rawName] = replacement.name.split(":", 2);
			const registeredName = kind === "command" ? `/${rawName}` : kind === "flag" ? `--${rawName}` : rawName;
			warnings?.push({
				path: extension.path,
				warning: `Extension ${replacement.extension.path} registers ${kind} \`${registeredName}\`, so built-in extension \`${builtinName}\` was not loaded. To use \`${builtinName}\`, run \`${APP_NAME} config\` and make sure it is enabled under Built-in extensions, then disable or remove the existing extension. We recommend only having one or the other loaded at a time.`,
			});
		}
		return false;
	});
}

export interface ResourceLoader {
	getExtensions(): LoadExtensionsResult;
	emitExtensionEvent?(channel: string, data: unknown): void;
	onExtensionEvent?(channel: string, handler: (data: unknown) => void): () => void;
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
	getAgentsFiles(): { agentsFiles: ContextFile[]; diagnostics?: ResourceDiagnostic[] };
	getSystemPrompt(): string | undefined;
	getSystemPromptSource(): { path: string } | undefined;
	getAppendSystemPrompt(): string[];
	getLoadedHookSources?(): LoadedHookSources;
	getAppendSystemPromptSources(): Array<{ path: string }>;
	extendResources(paths: ResourceExtensionPaths): void;
	reload(options?: ResourceLoaderReloadOptions): Promise<void>;
}

function resolvePromptInput(input: string | undefined, description: string): string | undefined {
	if (!input) {
		return undefined;
	}

	if (existsSync(input)) {
		try {
			return stripBom(readFileSync(input, "utf-8"));
		} catch (error) {
			console.error(chalk.yellow(`Warning: Could not read ${description} file ${input}: ${error}`));
			return input;
		}
	}

	return input;
}

const GENERATED_GLOBAL_EXTENSION_BANNER = GENERATED_SHIM_BANNER;

const VENDORED_BUILTIN_EXTENSION_PACKAGES: ReadonlyArray<{ builtinId: string; packageName: string }> = [
	{ builtinId: "anthropic-bash", packageName: "pi-anthropic-bash" },
	{ builtinId: "anthropic-web-search", packageName: "pi-anthropic-web-search" },
	{ builtinId: "gpt-apply-patch", packageName: "pi-apply-patch" },
	{ builtinId: "bash-timeout", packageName: "pi-bash-timeout" },
	{ builtinId: "openai-web-search", packageName: "pi-openai-web-search" },
	{ builtinId: "todowrite", packageName: "pi-todotools" },
	{ builtinId: "codemode", packageName: "@code-yeongyu/senpi-codemode" },
];
/**
 * The shim records an absolute path, and `getPackageDir()` derives from
 * `import.meta.url`. A session launched through the npm bin symlink and one
 * launched from the real checkout therefore spell the SAME build differently,
 * so each rewrote the other's shim and every rewrite reloaded every other
 * session. Canonicalizing collapses both spellings to one path.
 */
export function canonicalizeGlobalDefaultExtensionModulePath(modulePath: string): string {
	// A session running from its runtime snapshot names the snapshot's copy; the shim outlives
	// that snapshot and is shared by every build's sessions, so it names the install instead.
	const installPath = resolveInstallPath(modulePath, findNodePackageDir(dirname(modulePath)));
	try {
		return realpathSync(installPath);
	} catch {
		return installPath;
	}
}

function getGlobalDefaultExtensionModulePath(extensionId: (typeof globalDefaultExtensionIds)[number]): string {
	const packageDir = getPackageDir();
	const runningFromSource = fileURLToPath(import.meta.url).includes(`${sep}src${sep}core${sep}resource-loader.`);
	const sourceRoot = runningFromSource ? "src" : "dist";
	const extensionFile = runningFromSource ? `${extensionId}.ts` : `${extensionId}.js`;
	const packageDirIsSourceRootPath = join(packageDir, "core", "extensions", "builtin", extensionFile);
	if (!runningFromSource && existsSync(packageDirIsSourceRootPath)) {
		return canonicalizeGlobalDefaultExtensionModulePath(packageDirIsSourceRootPath);
	}
	return canonicalizeGlobalDefaultExtensionModulePath(
		join(packageDir, sourceRoot, "core", "extensions", "builtin", extensionFile),
	);
}

// A write-denied agent dir (a sandboxed review child, senpi#6287) is left as it is: a missing default
// extension shim is not seeded, so that default does not load, and a stale shim keeps loading whatever it
// points at. Startup survives either way, and each denied write is reported as an extension warning so a
// permission problem in a normal agent dir is visible; any other error is a real failure.
function seedWritable(write: () => void, path: string, denied: Array<{ path: string; warning: string }>): boolean {
	try {
		write();
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") throw error;
		denied.push({
			path,
			warning: `Default extension shim not written (${code}); the extensions directory is not writable, so this default extension is not refreshed.`,
		});
		return false;
	}
}

function buildGlobalDefaultExtensionShim(modulePath: string): string {
	return `${GENERATED_GLOBAL_EXTENSION_BANNER}export { default } from ${JSON.stringify(pathToFileURL(modulePath).href)};\n`;
}

function pointsToLiveBuiltin(target: string, id: GlobalDefaultExtensionId): boolean {
	return namesBuiltin(target, id) && statSync(target, { throwIfNoEntry: false })?.isFile() === true;
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	/** Visibility class of the session these resources are loaded for; defaults to `interactive`. */
	sessionKind?: SessionKind;
	/** Opaque labels the session was opened with; defaults to `{}`. */
	sessionContext?: SessionContext;
	/** Where the extensions run (`pi.placement`); defaults to `fused`. */
	placement?: ExtensionPlacement;
	eventBus?: EventBus;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	additionalHookPaths?: string[];
	extensionFactories?: InlineExtension[];
	mcpRegistry?: HostMcpRegistry;
	noExtensions?: boolean;
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	/** Appended after `appendSystemPrompt` as literal text, never read as a file (a session's own persona). */
	appendSystemPromptText?: string;
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: ContextFile[] }) => {
		agentsFiles: ContextFile[];
	};
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	/** The per-session facts every extension of this session is loaded with. */
	private extensionSession: ExtensionSessionProfile;
	private eventBus: EventBus;
	private packageManager: DefaultPackageManager;
	private additionalExtensionPaths: string[];
	private additionalSkillPaths: string[];
	private additionalPromptTemplatePaths: string[];
	private additionalThemePaths: string[];
	private additionalHookPaths: string[];
	private builtinExtensionFactories: BuiltinExtensionFactory[];
	private extensionFactories: InlineExtension[];
	private builtinExtensions: Map<string, BuiltinExtension>;
	private noExtensions: boolean;
	private noSkills: boolean;
	private noPromptTemplates: boolean;
	private noThemes: boolean;
	private noContextFiles: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private appendSystemPromptText?: string;
	private extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	private skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	private promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	private themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	private agentsFilesOverride?: (base: { agentsFiles: ContextFile[] }) => {
		agentsFiles: ContextFile[];
	};

	private extensionsResult: LoadExtensionsResult;
	private skills: Skill[];
	private skillDiagnostics: ResourceDiagnostic[];
	private prompts: PromptTemplate[];
	private promptDiagnostics: ResourceDiagnostic[];
	private themes: Theme[];
	private themeDiagnostics: ResourceDiagnostic[];
	private agentsFiles: ContextFile[];
	private contextDiagnostics: ResourceDiagnostic[] = [];
	private systemPrompt?: string;
	private systemPromptSourcePath?: string;
	private appendSystemPrompt: string[];
	private appendSystemPromptSourcePaths: string[];
	private lastSkillPaths: string[];
	private extensionSkillSourceInfos: Map<string, SourceInfo>;
	private extensionPromptSourceInfos: Map<string, SourceInfo>;
	private extensionThemeSourceInfos: Map<string, SourceInfo>;
	private resourceMetadataByPath: Map<string, PathMetadata>;
	private lastPromptPaths: string[];
	private lastThemePaths: string[];
	private globalHookSourcePaths: string[];
	private projectHookSourcePaths: string[];
	private preSessionHookSourcePaths: string[];
	private loadedHookSources: LoadedHookSources;
	private loaded: boolean;
	private resolveLapsedProjectTrust: ResourceLoaderReloadOptions["resolveLapsedProjectTrust"];
	private deniedSeedWarnings: Array<{ path: string; warning: string }> = [];

	constructor(options: DefaultResourceLoaderOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir);
		this.extensionSession = {
			sessionKind: options.sessionKind ?? "interactive",
			sessionContext: options.sessionContext ?? EMPTY_SESSION_CONTEXT,
			placement: options.placement ?? "fused",
		};
		this.eventBus = options.eventBus ?? createEventBus();
		const factories = options.extensionFactories ?? [];
		const hostFactories = factories.flatMap((input) =>
			typeof input !== "function" && input.host ? [{ id: input.name, factory: input.factory }] : [],
		);
		this.extensionFactories = factories.filter(
			(input) => !(typeof input !== "function" && input.host) && !isBuiltinExtension(input),
		);
		this.builtinExtensions = new Map(factories.filter(isBuiltinExtension).map((input) => [input.name, input]));
		this.packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			builtinExtensions: [...this.builtinExtensions.keys()],
		});
		this.additionalExtensionPaths = options.additionalExtensionPaths ?? [];
		this.additionalSkillPaths = options.additionalSkillPaths ?? [];
		this.additionalPromptTemplatePaths = options.additionalPromptTemplatePaths ?? [];
		this.additionalThemePaths = options.additionalThemePaths ?? [];
		this.additionalHookPaths = options.additionalHookPaths ?? [];
		this.builtinExtensionFactories =
			options.mcpRegistry === undefined
				? builtinExtensions
				: builtinExtensions.map((extension) =>
						extension.id === "mcp"
							? {
									...extension,
									factory: (pi) =>
										createMcpExtension(new McpService({ mcpRegistry: options.mcpRegistry }))(pi),
								}
							: extension,
					);
		this.builtinExtensionFactories = [...this.builtinExtensionFactories, ...hostFactories];
		this.noExtensions = options.noExtensions ?? false;
		this.noSkills = options.noSkills ?? false;
		this.noPromptTemplates = options.noPromptTemplates ?? false;
		this.noThemes = options.noThemes ?? false;
		this.noContextFiles = options.noContextFiles ?? false;
		this.systemPromptSource = options.systemPrompt;
		this.appendSystemPromptSource = options.appendSystemPrompt;
		this.appendSystemPromptText = options.appendSystemPromptText;
		this.extensionsOverride = options.extensionsOverride;
		this.skillsOverride = options.skillsOverride;
		this.promptsOverride = options.promptsOverride;
		this.themesOverride = options.themesOverride;
		this.agentsFilesOverride = options.agentsFilesOverride;

		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
		this.skills = [];
		this.skillDiagnostics = [];
		this.prompts = [];
		this.promptDiagnostics = [];
		this.themes = [];
		this.themeDiagnostics = [];
		this.agentsFiles = [];
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.lastSkillPaths = [];
		this.skillAllowList = undefined;
		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.extensionThemeSourceInfos = new Map();
		this.resourceMetadataByPath = new Map();
		this.lastPromptPaths = [];
		this.lastThemePaths = [];
		this.globalHookSourcePaths = [];
		this.projectHookSourcePaths = [];
		this.preSessionHookSourcePaths = [];
		this.loadedHookSources = this.buildLoadedHookSources([]);
		this.loaded = false;
	}

	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}

	emitExtensionEvent(channel: string, data: unknown): void {
		this.eventBus.emit(channel, data);
	}

	onExtensionEvent(channel: string, handler: (data: unknown) => void): () => void {
		return this.eventBus.on(channel, handler);
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: this.prompts, diagnostics: this.promptDiagnostics };
	}

	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		return { themes: this.themes, diagnostics: this.themeDiagnostics };
	}

	getAgentsFiles(): { agentsFiles: ContextFile[]; diagnostics: ResourceDiagnostic[] } {
		return { agentsFiles: this.agentsFiles, diagnostics: this.contextDiagnostics };
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return this.systemPromptSourcePath ? { path: this.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getLoadedHookSources(): LoadedHookSources {
		return this.loadedHookSources;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return this.appendSystemPromptSourcePaths.map((path) => ({ path }));
	}

	extendResources(paths: ResourceExtensionPaths): void {
		const skillPaths = this.normalizeExtensionPaths(paths.skillPaths ?? []);
		const promptPaths = this.normalizeExtensionPaths(paths.promptPaths ?? []);
		const themePaths = this.normalizeExtensionPaths(paths.themePaths ?? []);
		const hookPaths = this.normalizeExtensionPaths(paths.hookPaths ?? []);

		for (const entry of skillPaths) {
			this.extensionSkillSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}
		for (const entry of promptPaths) {
			this.extensionPromptSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}
		for (const entry of themePaths) {
			this.extensionThemeSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}

		if (paths.skillAllowList !== undefined) {
			this.skillAllowList = narrowSkillAllowList(this.skillAllowList, paths.skillAllowList);
		}
		if (skillPaths.length > 0) {
			this.lastSkillPaths = this.mergePaths(
				this.lastSkillPaths,
				skillPaths.map((entry) => entry.path),
			);
		}
		if (skillPaths.length > 0 || paths.skillAllowList !== undefined) {
			this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
		}

		if (promptPaths.length > 0) {
			this.lastPromptPaths = this.mergePaths(
				this.lastPromptPaths,
				promptPaths.map((entry) => entry.path),
			);
			this.updatePromptsFromPaths(this.lastPromptPaths, this.resourceMetadataByPath);
		}

		if (themePaths.length > 0) {
			this.lastThemePaths = this.mergePaths(
				this.lastThemePaths,
				themePaths.map((entry) => entry.path),
			);
			this.updateThemesFromPaths(this.lastThemePaths, this.resourceMetadataByPath);
		}

		if (hookPaths.length > 0) {
			const runtimeHookSourcePaths = this.mergePaths(
				[...this.loadedHookSources.runtimeHookSourcePaths],
				hookPaths.map((entry) => entry.path),
			);
			this.loadedHookSources = this.buildLoadedHookSources(runtimeHookSourcePaths);
		}
	}

	async loadProjectTrustExtensions(options: { readonly refresh?: boolean } = {}): Promise<LoadExtensionsResult> {
		// Force untrusted project settings for the bootstrap pass. This keeps project-local
		// extensions/packages out while still loading user/global and temporary CLI extensions.
		this.settingsManager.setProjectTrusted(false);
		await this.settingsManager.reload();
		return this.loadCurrentExtensionSet({ includeInlineFactories: true, ...options });
	}

	/** Set once any load under trust found gated project content; never cleared for the life of this loader. */
	private projectContentLoaded = false;

	/** Whether this loader ever loaded under trust while the folder had gated project content. */
	hasLoadedProjectContent(): boolean {
		return this.projectContentLoaded;
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		resetTimings("extensions");

		// A re-load of this loader is the signal that disk may have changed - it
		// must not read package resolution through the host memo (a package's own
		// manifest is not in the key). The extension module cache needs no clearing:
		// it drops its generation itself when a compiled source file changes, and
		// clearing it here compiled an unevictable module graph on every reload.
		const refresh = this.loaded;
		this.ensureGlobalDefaultExtensions();
		if (options?.resolveLapsedProjectTrust) this.resolveLapsedProjectTrust = options.resolveLapsedProjectTrust;
		const resolveProjectTrust =
			options?.resolveProjectTrust ??
			((await this.settingsManager.needsProjectTrustDecision()) ? this.resolveLapsedProjectTrust : undefined);
		let preTrustExtensions: LoadExtensionsResult | undefined;
		if (resolveProjectTrust) {
			preTrustExtensions = await this.loadProjectTrustExtensions({ refresh });
			const projectTrusted = await resolveProjectTrust({ extensionsResult: preTrustExtensions });
			this.settingsManager.setProjectTrusted(projectTrusted);
		}

		// reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state.
		const settingsAreFresh =
			options?.settingsAlreadyReloadedFor === this.settingsManager && resolveProjectTrust === undefined;
		if (!settingsAreFresh) {
			await this.settingsManager.reload();
		}
		// Synchronous like the settings read above: an await here would let a session disposed mid-reload bail before
		// its runner loads (#2852).
		if (this.settingsManager.isProjectTrusted() && !this.projectContentLoaded)
			this.projectContentLoaded = listTrustGatedProjectContent(this.cwd, this.agentDir).length > 0;
		const { resolvedPaths, cliExtensionPaths } = await this.resolvePackagePaths({ refresh });
		this.userSkillRoots = [...(resolvedPaths.skillRoots ?? []), ...(cliExtensionPaths.skillRoots ?? [])]
			.filter((selection) => selection.kind === "user")
			.map((selection) => selection.selectedRoot);
		this.ignoredSkillFiles = this.noSkills ? [] : [...(resolvedPaths.ignoredSkills ?? [])];
		this.ignoredSkillProvenance = resolvedPaths.ignoredSkillProvenance;
		this.untrustedSkills = this.noSkills ? [] : (resolvedPaths.untrustedSkills ?? []);
		time("packageResolve", "extensions");
		// Keep package metadata available for later extendResources() passes.
		this.resourceMetadataByPath = new Map();
		const metadataByPath = this.resourceMetadataByPath;

		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.extensionThemeSourceInfos = new Map();
		this.skillAllowList = undefined;

		// Helper to extract enabled paths and store metadata
		const getEnabledResources = (resources: ResolvedResource[]): ResolvedResource[] => {
			for (const r of resources) {
				if (!metadataByPath.has(r.path)) {
					metadataByPath.set(r.path, r.metadata);
				}
			}
			return resources.filter((r) => r.enabled);
		};

		const getEnabledPaths = (resources: ResolvedResource[]): string[] =>
			getEnabledResources(resources).map((r) => r.path);
		const enabledExtensions = getEnabledPaths(resolvedPaths.extensions);
		const enabledSkillResources = getEnabledResources(resolvedPaths.skills);
		const enabledPrompts = getEnabledPaths(resolvedPaths.prompts);
		const enabledThemes = getEnabledPaths(resolvedPaths.themes);
		const enabledHookResources = getEnabledResources(resolvedPaths.hooks);

		const enabledSkills = enabledSkillResources.map((resource) => this.mapSkillPath(resource, metadataByPath));

		// Add CLI paths metadata. Explicit -e/-s resources must keep CLI precedence
		// even when they resolve through a package manifest. A package that declared
		// itself part of the harness keeps the system scope and root it resolved to.
		const cliMetadata = (resource: ResolvedResource): PathMetadata =>
			resource.metadata.scope === "system"
				? {
						source: "cli",
						scope: "system",
						origin: "top-level",
						baseDir: resource.metadata.baseDir,
						skillProvenance: {
							kind: "user",
							selectedRoot: resource.metadata.skillProvenance?.selectedRoot ?? resource.path,
						},
					}
				: {
						source: "cli",
						scope: "temporary",
						origin: "top-level",
						skillProvenance: {
							kind: "user",
							selectedRoot: resource.metadata.skillProvenance?.selectedRoot ?? resource.path,
						},
					};
		for (const resources of [
			cliExtensionPaths.extensions,
			cliExtensionPaths.skills,
			cliExtensionPaths.prompts,
			cliExtensionPaths.themes,
			cliExtensionPaths.hooks,
		]) {
			for (const r of resources) {
				metadataByPath.set(r.path, cliMetadata(r));
			}
		}

		const cliEnabledExtensions = getEnabledPaths(cliExtensionPaths.extensions);
		const cliEnabledSkills = getEnabledPaths(cliExtensionPaths.skills);
		const cliEnabledPrompts = getEnabledPaths(cliExtensionPaths.prompts);
		const cliEnabledThemes = getEnabledPaths(cliExtensionPaths.themes);
		const cliEnabledHooks = getEnabledPaths(cliExtensionPaths.hooks);

		this.globalHookSourcePaths = enabledHookResources
			.filter((resource) => resource.metadata.scope === "user")
			.map((resource) => resource.path);
		this.projectHookSourcePaths = enabledHookResources
			.filter((resource) => resource.metadata.scope === "project")
			.map((resource) => resource.path);
		this.preSessionHookSourcePaths = this.mergePaths(cliEnabledHooks, this.additionalHookPaths);
		this.loadedHookSources = this.buildLoadedHookSources([...this.loadedHookSources.runtimeHookSourcePaths]);

		const extensionPaths = this.noExtensions
			? cliEnabledExtensions
			: this.mergePaths(cliEnabledExtensions, enabledExtensions);
		// `builtin:<name>` paths name no file, so they never take part in package-identity dedupe.
		const shadowedExtensionPaths = this.shadowVendoredBuiltinExtensionPaths(extensionPaths, metadataByPath);
		const dedupedFilePaths = new Set(
			dedupePathsByPackageIdentity(shadowedExtensionPaths.filter((path) => !isSyntheticPath(path))),
		);
		const dedupedExtensionPaths = shadowedExtensionPaths.filter(
			(path) => isSyntheticPath(path) || dedupedFilePaths.has(path),
		);

		const packageWarnings = collectExtensionPackageWarnings(dedupedExtensionPaths, metadataByPath);
		if (!this.noExtensions)
			packageWarnings.push(...(resolvedPaths.unsupportedExtensionFiles ?? []).map(unsupportedExtensionWarning));
		const extensionsResult = await this.loadFinalExtensionSet(dedupedExtensionPaths, preTrustExtensions);
		mergeExtensionWarnings(extensionsResult, packageWarnings);
		mergeExtensionWarnings(extensionsResult, this.deniedSeedWarnings);
		for (const p of this.additionalExtensionPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved)) {
					extensionsResult.errors.push({ path: resolved, error: `Extension path does not exist: ${resolved}` });
				}
			}
		}
		this.extensionsResult = this.extensionsOverride ? this.extensionsOverride(extensionsResult) : extensionsResult;
		this.applyExtensionSourceInfo(this.extensionsResult.extensions, metadataByPath);

		const skillPaths = dedupePathsByPackageIdentity(
			this.noSkills
				? this.mergePaths(cliEnabledSkills, this.additionalSkillPaths)
				: this.mergePaths([...cliEnabledSkills, ...enabledSkills], this.additionalSkillPaths),
		);

		this.lastSkillPaths = skillPaths;
		this.updateSkillsFromPaths(skillPaths, metadataByPath);
		time("skills", "extensions");
		for (const p of this.additionalSkillPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.skillDiagnostics.some((d) => d.path === resolved)) {
					this.skillDiagnostics.push({
						type: "error",
						kind: "read-error",
						message: "Skill path does not exist",
						path: resolved,
					});
				}
			}
		}

		const promptPaths = this.noPromptTemplates
			? this.mergePaths(cliEnabledPrompts, this.additionalPromptTemplatePaths)
			: this.mergePaths([...cliEnabledPrompts, ...enabledPrompts], this.additionalPromptTemplatePaths);

		this.lastPromptPaths = promptPaths;
		this.updatePromptsFromPaths(promptPaths, metadataByPath);
		time("prompts", "extensions");
		for (const p of this.additionalPromptTemplatePaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.promptDiagnostics.some((d) => d.path === resolved)) {
					this.promptDiagnostics.push({
						type: "error",
						message: "Prompt template path does not exist",
						path: resolved,
					});
				}
			}
		}

		const themePaths = this.noThemes
			? this.mergePaths(cliEnabledThemes, this.additionalThemePaths)
			: this.mergePaths([...cliEnabledThemes, ...enabledThemes], this.additionalThemePaths);

		this.lastThemePaths = themePaths;
		this.updateThemesFromPaths(themePaths, metadataByPath);
		time("themes", "extensions");
		for (const p of this.additionalThemePaths) {
			const resolved = this.resolveResourcePath(p);
			if (!existsSync(resolved) && !this.themeDiagnostics.some((d) => d.path === resolved)) {
				this.themeDiagnostics.push({ type: "error", message: "Theme path does not exist", path: resolved });
			}
		}

		const agentsFiles = {
			agentsFiles: this.noContextFiles
				? Object.assign([], { diagnostics: [] })
				: loadProjectContextFiles({
						cwd: this.cwd,
						agentDir: this.agentDir,
						...this.settingsManager.getSettings().contextFiles,
						// senpi#5567: user settings only; a project's settings never redirect the global file.
						globalPath: this.settingsManager.getGlobalContextFilePath(),
						// omo#15455: user layer and environment only, like globalPath.
						instructionScope: this.settingsManager.getInstructionScope(this.agentDir),
					}),
		};
		const resolvedAgentsFiles = this.agentsFilesOverride ? this.agentsFilesOverride(agentsFiles) : agentsFiles;
		this.agentsFiles = [...resolvedAgentsFiles.agentsFiles];
		this.contextDiagnostics = agentsFiles.agentsFiles.diagnostics;
		time("contextFiles", "extensions");

		// SYSTEM.md / APPEND_SYSTEM.md file discovery was intentionally removed; the explicit
		// options are the only static prompt source (see packages/coding-agent/changes.md).
		this.systemPrompt = resolvePromptInput(this.systemPromptSource, "system prompt");
		this.appendSystemPrompt = (this.appendSystemPromptSource ?? [])
			.map((source) => resolvePromptInput(source, "append system prompt"))
			.filter((source): source is string => source !== undefined)
			.concat(this.appendSystemPromptText === undefined ? [] : [this.appendSystemPromptText]);
		this.systemPromptSourcePath =
			this.systemPromptSource && existsSync(this.systemPromptSource)
				? resolvePath(this.systemPromptSource)
				: undefined;
		this.appendSystemPromptSourcePaths = (this.appendSystemPromptSource ?? [])
			.filter((source) => existsSync(source))
			.map((source) => resolvePath(source));
		this.loaded = true;
	}

	private ensureGlobalDefaultExtensions(): void {
		if (resolve(this.agentDir) !== resolve(getAgentDir())) {
			return;
		}

		const extensionsDir = join(this.agentDir, "extensions");
		this.deniedSeedWarnings = [];
		if (!seedWritable(() => mkdirSync(extensionsDir, { recursive: true }), extensionsDir, this.deniedSeedWarnings))
			return;

		for (const extensionId of globalDefaultExtensionIds) {
			// A compiled binary and the bundle-only npm package have no on-disk builtin module; the shim still names the
			// builtin's path, which the loader resolves to this process's in-process factory (generated-default-shim.ts).
			const modulePath = getGlobalDefaultExtensionModulePath(extensionId);
			const targetPath = getGlobalDefaultExtensionShimPath(this.agentDir, extensionId);
			const shim = buildGlobalDefaultExtensionShim(modulePath);
			if (existsSync(targetPath)) {
				const existing = readFileSync(targetPath, "utf-8");
				if (existing === shim) continue;
				const target = generatedShimTarget(existing);
				if (target === undefined || pointsToLiveBuiltin(target, extensionId)) {
					continue;
				}

				seedWritable(() => writeFileSync(targetPath, shim, "utf-8"), targetPath, this.deniedSeedWarnings);
				continue;
			}

			seedWritable(() => writeFileSync(targetPath, shim, "utf-8"), targetPath, this.deniedSeedWarnings);
		}
	}

	private resolvePackagePaths(options: { readonly refresh?: boolean } = {}) {
		return memoizeResolvedPaths(
			resolvedPathsMemoKey({
				agentDir: this.agentDir,
				cwd: this.cwd,
				projectTrusted: this.settingsManager.isProjectTrusted(),
				globalSettings: this.settingsManager.getGlobalSettings(),
				projectSettings: this.settingsManager.getProjectSettings(),
				additionalExtensionPaths: this.additionalExtensionPaths,
			}),
			async () => ({
				resolvedPaths: await this.packageManager.resolve(),
				cliExtensionPaths: await this.packageManager.resolveExtensionSources(this.additionalExtensionPaths, {
					temporary: true,
				}),
			}),
			options,
		);
	}

	private buildGlobalDefaultExtensionLoadOptions(): ExtensionSessionProfile & {
		factoryResolver: ExtensionFactoryResolver;
	} {
		return {
			factoryResolver: (_extensionPath, resolvedPath) =>
				resolveGeneratedDefaultExtensionFactory(resolvedPath, this.agentDir),
			...this.extensionSession,
		};
	}

	private async loadCurrentExtensionSet(options: {
		includeInlineFactories: boolean;
		readonly refresh?: boolean;
	}): Promise<LoadExtensionsResult> {
		const { resolvedPaths, cliExtensionPaths } = await this.resolvePackagePaths({ refresh: options.refresh });
		const enabledExtensions = resolvedPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		const cliEnabledExtensions = cliExtensionPaths.extensions.filter((r) => r.enabled).map((r) => r.path);
		// Built-in extensions wait for the final pass: project settings can disable them, and a loaded
		// extension cannot be unloaded.
		const extensionPaths = (
			this.noExtensions ? cliEnabledExtensions : this.mergePaths(cliEnabledExtensions, enabledExtensions)
		).filter((path) => !path.startsWith(BUILTIN_PATH_PREFIX));
		const metadataByPath = new Map(
			[...resolvedPaths.extensions, ...cliExtensionPaths.extensions].map((resource) => [
				resource.path,
				resource.metadata,
			]),
		);
		const packageWarnings = collectExtensionPackageWarnings(extensionPaths, metadataByPath);
		if (!this.noExtensions)
			packageWarnings.push(...(resolvedPaths.unsupportedExtensionFiles ?? []).map(unsupportedExtensionWarning));
		const extensionsResult = await loadExtensions(
			extensionPaths,
			this.cwd,
			this.eventBus,
			undefined,
			this.buildGlobalDefaultExtensionLoadOptions(),
		);
		mergeExtensionWarnings(extensionsResult, packageWarnings);
		if (!options.includeInlineFactories) {
			return extensionsResult;
		}

		const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
		extensionsResult.extensions.push(...inlineExtensions.extensions);
		extensionsResult.errors.push(...inlineExtensions.errors);
		const replacementWarnings: Array<{ path: string; warning: string }> = [];
		extensionsResult.extensions = omitReplacedExtensions(extensionsResult.extensions, replacementWarnings);
		mergeExtensionWarnings(extensionsResult, replacementWarnings);
		return extensionsResult;
	}

	private resolveExtensionLoadPath(path: string): string {
		return isSyntheticPath(path) ? path : resolvePath(path, this.cwd, { normalizeUnicodeSpaces: true });
	}

	/**
	 * Load extension paths: files from disk and `builtin:<name>` paths. A name resolves first against the
	 * caller-supplied built-in inline extensions, then against the fork builtin registry
	 * (`extensions/builtin/index.ts`), so `-e builtin:<id>` loads a registry builtin the settings disabled;
	 * one that is already active loads as `<builtin:id>` from `loadExtensionFactories()`, so naming it
	 * again is a no-op.
	 */
	private async loadExtensionPaths(paths: string[], runtime?: ExtensionRuntime): Promise<LoadExtensionsResult> {
		const isBuiltinPath = (path: string) => path.startsWith(BUILTIN_PATH_PREFIX);
		const result = await loadExtensions(
			paths.filter((path) => !isBuiltinPath(path)),
			this.cwd,
			this.eventBus,
			runtime,
			this.buildGlobalDefaultExtensionLoadOptions(),
		);
		const builtinPaths = paths.filter(isBuiltinPath);
		const activeRegistryIds = builtinPaths.length > 0 ? this.getActiveBuiltinExtensionIds() : new Set<string>();
		for (const path of builtinPaths) {
			const name = path.slice(BUILTIN_PATH_PREFIX.length);
			const registryBuiltin = this.builtinExtensionFactories.find((extension) => extension.id === name);
			const builtin = this.builtinExtensions.get(name);
			if (!builtin && registryBuiltin && activeRegistryIds.has(name)) continue;
			const factory = builtin?.factory ?? registryBuiltin?.factory;
			if (!factory) {
				result.errors.push({ path, error: `Unknown built-in extension: ${path}` });
				continue;
			}
			try {
				const extension = await loadExtensionFromFactory(
					factory,
					this.cwd,
					this.eventBus,
					result.runtime,
					path,
					this.extensionSession,
				);
				extension.hidden = builtin !== undefined;
				extension.replaceable = builtin?.replaceable === true;
				result.extensions.push(extension);
			} catch (error) {
				result.errors.push({ path, error: error instanceof Error ? error.message : "failed to load extension" });
			}
		}
		return result;
	}

	private async loadFinalExtensionSet(
		extensionPaths: string[],
		preTrustExtensions: LoadExtensionsResult | undefined,
	): Promise<LoadExtensionsResult> {
		if (!preTrustExtensions) {
			const extensionsResult = await this.loadExtensionPaths(extensionPaths);
			const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
			extensionsResult.extensions.unshift(...inlineExtensions.extensions);
			await this.placeRequiredInternalBuiltins(extensionsResult);
			const replacementWarnings: Array<{ path: string; warning: string }> = [];
			extensionsResult.extensions = omitReplacedExtensions(extensionsResult.extensions, replacementWarnings);
			mergeExtensionWarnings(extensionsResult, replacementWarnings);
			this.rebuildExtensionFlagDefaults(extensionsResult);
			extensionsResult.errors.push(...inlineExtensions.errors);
			this.addExtensionConflictDiagnostics(extensionsResult);
			return extensionsResult;
		}

		const preloaded = preTrustExtensions.extensions;
		const preloadedByPath = new Map(
			preloaded
				.filter((extension) => !extension.path.startsWith("<inline:"))
				.map((extension) => [extension.resolvedPath, extension]),
		);
		const failedPreloadPaths = new Set(
			preTrustExtensions.errors.map((error) => this.resolveExtensionLoadPath(error.path)),
		);
		const remainingPaths = extensionPaths.filter((path) => {
			const resolvedPath = this.resolveExtensionLoadPath(path);
			return !preloadedByPath.has(resolvedPath) && !failedPreloadPaths.has(resolvedPath);
		});
		const remainingExtensions = await this.loadExtensionPaths(remainingPaths, preTrustExtensions.runtime);
		const loadedByPath = new Map(preloadedByPath);
		for (const extension of remainingExtensions.extensions) {
			loadedByPath.set(extension.resolvedPath, extension);
		}

		const bundledExtensionPaths = this.getBundledExtensionEntryPaths();
		const factoryExtensions = preTrustExtensions.extensions.filter(
			(extension) =>
				extension.path.startsWith("<builtin:") ||
				extension.path.startsWith("<inline:") ||
				bundledExtensionPaths.has(extension.resolvedPath),
		);
		const orderedExtensions = extensionPaths
			.map((path) => loadedByPath.get(this.resolveExtensionLoadPath(path)))
			.filter((extension): extension is Extension => extension !== undefined);
		orderedExtensions.unshift(...factoryExtensions);

		const assembled: LoadExtensionsResult = {
			extensions: orderedExtensions,
			errors: [...preTrustExtensions.errors, ...remainingExtensions.errors],
			warnings: [...(preTrustExtensions.warnings ?? []), ...(remainingExtensions.warnings ?? [])],
			runtime: preTrustExtensions.runtime,
			eventBus: preTrustExtensions.eventBus ?? remainingExtensions.eventBus ?? this.eventBus,
		};
		await this.placeRequiredInternalBuiltins(assembled);
		const replacementWarnings: Array<{ path: string; warning: string }> = [];
		const extensionsResult: LoadExtensionsResult = {
			...assembled,
			extensions: omitReplacedExtensions(assembled.extensions, replacementWarnings),
		};
		mergeExtensionWarnings(extensionsResult, replacementWarnings);
		this.rebuildExtensionFlagDefaults(extensionsResult);
		this.addExtensionConflictDiagnostics(extensionsResult);
		return extensionsResult;
	}

	/**
	 * The one place internal builtins enter a final extension set (senpi#1146): whichever group selected the builtins
	 * that require them (settings, an explicit `builtin:<name>` path, before or after project trust), they load once,
	 * each right after the leading run of builtins the registry lists before it: behind the guards and policy when
	 * those lead the set, and ahead of every other extension (a later builtin, a bundled, inline or path extension),
	 * any of which may re-publish liveness in its session_start. An internal builtin handles no tool call, so one
	 * placed ahead of a guard (an inline extension leads the plain branch) takes no veto from it.
	 */
	private async placeRequiredInternalBuiltins(result: LoadExtensionsResult): Promise<void> {
		const builtinIdOf = (path: string): string | undefined =>
			path.startsWith("<builtin:") && path.endsWith(">")
				? path.slice("<builtin:".length, -1)
				: path.startsWith(BUILTIN_PATH_PREFIX)
					? path.slice(BUILTIN_PATH_PREFIX.length)
					: undefined;
		const selected = new Set(result.extensions.flatMap((extension) => builtinIdOf(extension.path) ?? []));
		const internals = requiredInternalBuiltins(this.builtinExtensionFactories, selected);
		if (internals.length === 0) return;
		const internalIds = new Set(internals.map((builtin) => builtin.id));
		const isInternal = (extension: Extension) => internalIds.has(builtinIdOf(extension.path) ?? "");
		const required: Extension[] = [];
		for (const builtin of internals) {
			const path = `<builtin:${builtin.id}>`;
			const loaded = result.extensions.find((extension) => builtinIdOf(extension.path) === builtin.id);
			if (loaded) {
				required.push(loaded);
				continue;
			}
			try {
				required.push(
					await loadExtensionFromFactory(
						builtin.factory,
						this.cwd,
						this.eventBus,
						result.runtime,
						path,
						this.extensionSession,
					),
				);
			} catch (error) {
				result.errors.push({ path, error: error instanceof Error ? error.message : "failed to load extension" });
			}
		}
		const registryIndex = (id: string | undefined): number =>
			id === undefined ? -1 : this.builtinExtensionFactories.findIndex((builtin) => builtin.id === id);
		const placed = result.extensions.filter((extension) => !isInternal(extension));
		for (const internal of required) {
			const own = registryIndex(builtinIdOf(internal.path));
			const listedEarlier = (extension: Extension): boolean => {
				const index = registryIndex(builtinIdOf(extension.path));
				return index !== -1 && index < own;
			};
			const end = placed.findIndex((extension) => !listedEarlier(extension));
			placed.splice(end === -1 ? placed.length : end, 0, internal);
		}
		result.extensions = placed;
	}

	private addExtensionConflictDiagnostics(extensionsResult: LoadExtensionsResult): void {
		// Detect extension conflicts (tools, commands, flags with same names from different extensions)
		// Keep all extensions loaded. Conflicts are reported as diagnostics, and precedence is handled by load order.
		const conflicts = this.detectExtensionConflicts(extensionsResult.extensions);
		for (const conflict of conflicts) {
			extensionsResult.errors.push({ path: conflict.path, error: conflict.message });
		}
	}

	private mapSkillPath(resource: ResolvedResource, metadataByPath: Map<string, PathMetadata>): string {
		if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") {
			return resource.path;
		}
		try {
			const stats = statSync(resource.path);
			if (!stats.isDirectory()) {
				return resource.path;
			}
		} catch {
			return resource.path;
		}
		const skillFile = join(resource.path, "SKILL.md");
		if (existsSync(skillFile)) {
			if (!metadataByPath.has(skillFile)) {
				metadataByPath.set(skillFile, resource.metadata);
			}
			return skillFile;
		}
		return resource.path;
	}

	private normalizeExtensionPaths(
		entries: Array<{ path: string; metadata: PathMetadata }>,
	): Array<{ path: string; metadata: PathMetadata }> {
		return entries.map((entry) => {
			const metadata = entry.metadata.baseDir
				? { ...entry.metadata, baseDir: this.resolveResourcePath(entry.metadata.baseDir) }
				: entry.metadata;
			return {
				path: this.resolveResourcePath(entry.path),
				metadata,
			};
		});
	}

	private buildLoadedHookSources(runtimeHookSourcePaths: readonly string[]): LoadedHookSources {
		return {
			agentDir: this.agentDir,
			cwd: this.cwd,
			globalHookSourcePaths: this.globalHookSourcePaths.map((path) => this.resolveResourcePath(path)),
			globalHooksPath: this.resolveResourcePath(join(this.agentDir, "hooks.json")),
			preSessionHookSourcePaths: this.preSessionHookSourcePaths.map((path) => this.resolveResourcePath(path)),
			projectHookSourcePaths: this.projectHookSourcePaths.map((path) => this.resolveResourcePath(path)),
			projectHooksPath: this.resolveResourcePath(join(this.cwd, CONFIG_DIR_NAME, "hooks.json")),
			runtimeHookSourcePaths: runtimeHookSourcePaths.map((path) => this.resolveResourcePath(path)),
		};
	}

	private userSkillRoots: string[] = [];
	/** The extensions' skill allow-list for this load; undefined lists every skill. */
	private skillAllowList: readonly string[] | undefined;
	private ignoredSkillFiles: string[] = [];
	private ignoredSkillProvenance?: ReadonlyMap<string, SkillProvenance>;
	private untrustedSkills: NonNullable<ResolvedPaths["untrustedSkills"]> = [];
	private updateSkillsFromPaths(skillPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let skillsResult: { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
		if (this.noSkills && skillPaths.length === 0) {
			skillsResult = { skills: [], diagnostics: [] };
		} else {
			skillsResult = loadSkills({
				cwd: this.cwd,
				agentDir: this.agentDir,
				skillPaths,
				includeDefaults: false,
				provenanceByPath: new Map<string, SkillProvenance>(
					skillPaths.map((path) => [
						path,
						metadataByPath?.get(path)?.skillProvenance ?? { kind: "user", selectedRoot: path },
					]),
				),
				userSkillRoots: [
					...this.userSkillRoots,
					...(this.settingsManager.getGlobalSettings().skills ?? [])
						.filter((path) => !/^[!+-]/.test(path))
						.map((path) => resolvePath(path, this.agentDir, { trim: true })),
				],
			});
		}
		const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
		this.skills = allowedSkills(resolvedSkills.skills, this.skillAllowList).map((skill) => ({
			...skill,
			sourceInfo:
				this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
				skill.sourceInfo ??
				this.getDefaultSourceInfoForPath(skill.filePath),
		}));
		this.skillDiagnostics = [
			...resolvedSkills.diagnostics,
			...ignoredSkillDiagnostics(this.ignoredSkillFiles, this.skills, this.ignoredSkillProvenance),
			...untrustedProjectSkillDiagnostics(this.untrustedSkills),
			...warnIfLargeSkillCatalog(this.skills),
		];
	}

	private updatePromptsFromPaths(promptPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let promptsResult: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
		if (this.noPromptTemplates && promptPaths.length === 0) {
			promptsResult = { prompts: [], diagnostics: [] };
		} else {
			const loaded = loadPromptTemplates({
				cwd: this.cwd,
				agentDir: this.agentDir,
				promptPaths,
				includeDefaults: false,
			});
			const deduped = this.dedupePrompts(loaded.templates);
			promptsResult = {
				prompts: deduped.prompts,
				diagnostics: [...loaded.diagnostics, ...deduped.diagnostics],
			};
		}
		const resolvedPrompts = this.promptsOverride ? this.promptsOverride(promptsResult) : promptsResult;
		this.prompts = resolvedPrompts.prompts.map((prompt) => ({
			...prompt,
			sourceInfo:
				this.findSourceInfoForPath(prompt.filePath, this.extensionPromptSourceInfos, metadataByPath) ??
				prompt.sourceInfo ??
				this.getDefaultSourceInfoForPath(prompt.filePath),
		}));
		this.promptDiagnostics = resolvedPrompts.diagnostics;
	}

	private updateThemesFromPaths(themePaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let themesResult: { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
		if (this.noThemes && themePaths.length === 0) {
			themesResult = { themes: [], diagnostics: [] };
		} else {
			// Theme construction only needs trueColor, so skip the unrelated tmux hyperlink probe.
			const colorMode = getTerminalColorMode({
				...detectCapabilities(() => false),
				...this.settingsManager.getTerminalCapabilityOverrides(),
			});
			const loaded = this.loadThemes(themePaths, false, colorMode);
			const deduped = this.dedupeThemes(loaded.themes);
			themesResult = { themes: deduped.themes, diagnostics: [...loaded.diagnostics, ...deduped.diagnostics] };
		}
		const resolvedThemes = this.themesOverride ? this.themesOverride(themesResult) : themesResult;
		this.themes = resolvedThemes.themes.map((theme) => {
			const sourcePath = theme.sourcePath;
			theme.sourceInfo = sourcePath
				? (this.findSourceInfoForPath(sourcePath, this.extensionThemeSourceInfos, metadataByPath) ??
					theme.sourceInfo ??
					this.getDefaultSourceInfoForPath(sourcePath))
				: theme.sourceInfo;
			return theme;
		});
		this.themeDiagnostics = resolvedThemes.diagnostics;
	}

	private applyExtensionSourceInfo(extensions: Extension[], metadataByPath: Map<string, PathMetadata>): void {
		const bundledPackageRoots = this.getBundledExtensionPackageRoots();
		for (const extension of extensions) {
			extension.sourceInfo =
				this.getHarnessExtensionSourceInfo(extension, bundledPackageRoots) ??
				this.findSourceInfoForPath(extension.path, undefined, metadataByPath) ??
				this.getDefaultSourceInfoForPath(extension.path);
			for (const command of extension.commands.values()) {
				command.sourceInfo = extension.sourceInfo;
			}
			for (const tool of extension.tools.values()) {
				tool.sourceInfo = extension.sourceInfo;
			}
		}
	}

	private findSourceInfoForPath(
		resourcePath: string,
		extraSourceInfos?: Map<string, SourceInfo>,
		metadataByPath?: Map<string, PathMetadata>,
	): SourceInfo | undefined {
		if (!resourcePath) {
			return undefined;
		}

		if (isSyntheticPath(resourcePath)) {
			return this.getDefaultSourceInfoForPath(resourcePath);
		}

		const normalizedResourcePath = resolve(resourcePath);
		if (extraSourceInfos) {
			for (const [sourcePath, sourceInfo] of extraSourceInfos.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return { ...sourceInfo, path: resourcePath };
				}
			}
		}

		if (metadataByPath) {
			const exact = metadataByPath.get(normalizedResourcePath) ?? metadataByPath.get(resourcePath);
			if (exact) {
				return createSourceInfo(resourcePath, exact);
			}

			for (const [sourcePath, metadata] of metadataByPath.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return createSourceInfo(resourcePath, metadata);
				}
			}
		}

		return undefined;
	}

	private getDefaultSourceInfoForPath(filePath: string): SourceInfo {
		const source = getSyntheticPathSource(filePath);
		if (source) {
			return {
				path: filePath,
				source,
				scope: source === "builtin" ? "system" : "temporary",
				origin: "top-level",
			};
		}

		const normalizedPath = resolve(filePath);
		const agentRoots = [
			join(this.agentDir, "skills"),
			join(this.agentDir, "prompts"),
			join(this.agentDir, "themes"),
			join(this.agentDir, "extensions"),
		];
		const projectRoots = [
			join(this.cwd, CONFIG_DIR_NAME, "skills"),
			join(this.cwd, CONFIG_DIR_NAME, "prompts"),
			join(this.cwd, CONFIG_DIR_NAME, "themes"),
			join(this.cwd, CONFIG_DIR_NAME, "extensions"),
		];

		for (const root of agentRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "user", origin: "top-level", baseDir: root };
			}
		}

		for (const root of projectRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "project", origin: "top-level", baseDir: root };
			}
		}

		return {
			path: filePath,
			source: "local",
			scope: "temporary",
			origin: "top-level",
			baseDir: statSync(normalizedPath).isDirectory() ? normalizedPath : resolve(normalizedPath, ".."),
		};
	}

	private mergePaths(primary: string[], additional: string[]): string[] {
		const merged: string[] = [];
		const seen = new Set<string>();

		for (const p of [...primary, ...additional]) {
			const resolved = this.resolveResourcePath(p);
			const canonicalPath = canonicalizePath(resolved);
			if (seen.has(canonicalPath)) continue;
			seen.add(canonicalPath);
			merged.push(resolved);
		}

		return merged;
	}

	private resolveResourcePath(p: string): string {
		return isSyntheticPath(p) ? p : resolvePath(p, this.cwd, { trim: true });
	}

	private getActiveBuiltinExtensionIds(): Set<string> {
		return selectActiveBuiltinIds(
			this.builtinExtensionFactories,
			bundledBuiltinExtensions.map((extension) => extension.id),
			{
				enabled: this.settingsManager.getEnabledBuiltinExtensions(),
				disabled: this.settingsManager.getDisabledBuiltinExtensions(),
			},
		);
	}

	private getShadowedVendoredBuiltinPackageNames(): Set<string> {
		const activeBuiltinExtensionIds = this.getActiveBuiltinExtensionIds();
		const packageNames = new Set<string>();
		for (const { builtinId, packageName } of VENDORED_BUILTIN_EXTENSION_PACKAGES) {
			if (activeBuiltinExtensionIds.has(builtinId)) {
				packageNames.add(packageName);
			}
		}
		return packageNames;
	}

	private shadowVendoredBuiltinExtensionPaths(
		extensionPaths: string[],
		metadataByPath: Map<string, PathMetadata>,
	): string[] {
		const shadowedPackageNames = this.getShadowedVendoredBuiltinPackageNames();
		if (shadowedPackageNames.size === 0) {
			return extensionPaths;
		}

		const filteredPaths: string[] = [];
		for (const extensionPath of extensionPaths) {
			if (isSyntheticPath(extensionPath)) {
				filteredPaths.push(extensionPath);
				continue;
			}
			const metadata = metadataByPath.get(extensionPath) ?? metadataByPath.get(resolve(extensionPath));
			if (metadata?.source === "cli") {
				filteredPaths.push(extensionPath);
				continue;
			}

			const packageIdentity = findNearestPackageIdentity(extensionPath);
			if (packageIdentity && shadowedPackageNames.has(packageIdentity.packageName)) {
				continue;
			}

			filteredPaths.push(extensionPath);
		}

		return filteredPaths;
	}

	private loadThemes(
		paths: string[],
		includeDefaults: boolean,
		colorMode: TerminalColorMode,
	): {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	} {
		const themes: Theme[] = [];
		const diagnostics: ResourceDiagnostic[] = [];
		if (includeDefaults) {
			const defaultDirs = [join(this.agentDir, "themes"), join(this.cwd, CONFIG_DIR_NAME, "themes")];

			for (const dir of defaultDirs) {
				this.loadThemesFromDir(dir, themes, diagnostics, colorMode);
			}
		}

		for (const p of paths) {
			const resolved = this.resolveResourcePath(p);
			if (!existsSync(resolved)) {
				diagnostics.push({ type: "warning", message: "theme path does not exist", path: resolved });
				continue;
			}

			try {
				const stats = statSync(resolved);
				if (stats.isDirectory()) {
					this.loadThemesFromDir(resolved, themes, diagnostics, colorMode);
				} else if (stats.isFile() && resolved.endsWith(".json")) {
					this.loadThemeFromFile(resolved, themes, diagnostics, colorMode);
				} else {
					diagnostics.push({ type: "warning", message: "theme path is not a json file", path: resolved });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to read theme path";
				diagnostics.push({ type: "warning", message, path: resolved });
			}
		}

		return { themes, diagnostics };
	}

	private loadThemesFromDir(
		dir: string,
		themes: Theme[],
		diagnostics: ResourceDiagnostic[],
		colorMode: TerminalColorMode,
	): void {
		if (!existsSync(dir)) {
			return;
		}

		try {
			const entries = readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				let isFile = entry.isFile();
				if (entry.isSymbolicLink()) {
					try {
						isFile = statSync(join(dir, entry.name)).isFile();
					} catch {
						continue;
					}
				}
				if (!isFile) {
					continue;
				}
				if (!entry.name.endsWith(".json")) {
					continue;
				}
				this.loadThemeFromFile(join(dir, entry.name), themes, diagnostics, colorMode);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read theme directory";
			diagnostics.push({ type: "warning", message, path: dir });
		}
	}

	private loadThemeFromFile(
		filePath: string,
		themes: Theme[],
		diagnostics: ResourceDiagnostic[],
		colorMode: TerminalColorMode,
	): void {
		try {
			themes.push(loadThemeFromPath(filePath, colorMode));
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to load theme";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
	}

	private async loadExtensionFactories(runtime: ExtensionRuntime): Promise<{
		extensions: Extension[];
		errors: Array<{ path: string; error: string }>;
	}> {
		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [];
		const activeBuiltinExtensionIds = this.getActiveBuiltinExtensionIds();

		for (const builtinExtension of this.builtinExtensionFactories) {
			if (!activeBuiltinExtensionIds.has(builtinExtension.id)) {
				continue;
			}

			const extensionPath = `<builtin:${builtinExtension.id}>`;
			try {
				const extension = await loadExtensionFromFactory(
					builtinExtension.factory,
					this.cwd,
					this.eventBus,
					runtime,
					extensionPath,
					this.extensionSession,
				);
				extensions.push(extension);
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to load extension";
				errors.push({ path: extensionPath, error: message });
			}
		}

		for (const bundledExtension of bundledBuiltinExtensions) {
			if (!activeBuiltinExtensionIds.has(bundledExtension.id)) {
				continue;
			}
			try {
				const packageJsonPath = bundledExtension.resolvePackage();
				const entries = this.resolvePackageExtensionEntries(packageJsonPath);
				if (entries.length === 0) {
					errors.push({
						path: `<builtin:${bundledExtension.id}>`,
						error: `Bundled extension package does not declare pi.extensions: ${packageJsonPath}`,
					});
					continue;
				}
				const bundledResult = await loadExtensions(
					entries,
					this.cwd,
					this.eventBus,
					runtime,
					this.extensionSession,
				);
				for (const extension of bundledResult.extensions) {
					if (isBunBinary) extension.path = `<builtin:${bundledExtension.id}>`;
					extensions.push(extension);
				}
				errors.push(...bundledResult.errors);
			} catch (error) {
				const message = error instanceof Error ? error.message : "package resolution failed";
				errors.push({
					path: `<builtin:${bundledExtension.id}>`,
					error: `Bundled extension unavailable: ${message}`,
				});
			}
		}

		for (const [index, input] of this.extensionFactories.entries()) {
			const isNamed = typeof input !== "function";
			const factory = isNamed ? input.factory : input;
			const extensionPath = `<inline:${isNamed ? input.name : index + 1}>`;
			try {
				const extension = await loadExtensionFromFactory(
					factory,
					this.cwd,
					this.eventBus,
					runtime,
					extensionPath,
					this.extensionSession,
				);
				extension.hidden = isNamed && input.hidden;
				extension.replaceable = isNamed && input.replaceable === true;
				extensions.push(extension);
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to load extension";
				errors.push({ path: extensionPath, error: message });
			}
		}

		return { extensions, errors };
	}

	private getBundledExtensionEntryPaths(): Set<string> {
		return new Set(this.getBundledExtensionPackageRoots().keys());
	}

	/**
	 * Source info for an extension file the harness itself provides: a bundled extension entry, or a
	 * global-default shim this loader generated under the agent extensions directory. A file at a shim
	 * path that no longer carries the generated banner is user-authored and gets no system scope.
	 */
	private getHarnessExtensionSourceInfo(
		extension: Extension,
		bundledPackageRoots: Map<string, string>,
	): SourceInfo | undefined {
		const bundledPackageRoot = bundledPackageRoots.get(extension.resolvedPath);
		if (bundledPackageRoot !== undefined) {
			return {
				path: extension.path,
				source: "builtin",
				scope: "system",
				origin: "top-level",
				baseDir: bundledPackageRoot,
			};
		}
		if (this.isGeneratedGlobalDefaultExtensionShimPath(extension.resolvedPath)) {
			return {
				path: extension.path,
				source: "builtin",
				scope: "system",
				origin: "top-level",
				baseDir: join(this.agentDir, "extensions"),
			};
		}
		return undefined;
	}

	private isGeneratedGlobalDefaultExtensionShimPath(resolvedPath: string): boolean {
		const shimPath = resolve(resolvedPath);
		const isShimPath = globalDefaultExtensionIds.some(
			(extensionId) => resolve(getGlobalDefaultExtensionShimPath(this.agentDir, extensionId)) === shimPath,
		);
		if (!isShimPath) {
			return false;
		}
		try {
			return generatedShimTarget(readFileSync(shimPath, "utf-8")) !== undefined;
		} catch {
			return false;
		}
	}

	/** Resolved entry path of every active bundled extension mapped to the root of the package that ships it. */
	private getBundledExtensionPackageRoots(): Map<string, string> {
		const packageRoots = new Map<string, string>();
		for (const bundledExtension of bundledBuiltinExtensions) {
			try {
				const packageJsonPath = bundledExtension.resolvePackage();
				const packageRoot = resolve(packageJsonPath, "..");
				for (const extensionPath of this.resolvePackageExtensionEntries(packageJsonPath)) {
					packageRoots.set(this.resolveExtensionLoadPath(extensionPath), packageRoot);
				}
			} catch {
				// Bundled resolution errors are already reported by loadExtensionFactories().
			}
		}
		return packageRoots;
	}

	private resolvePackageExtensionEntries(packageJsonPath: string): string[] {
		const packageJson: { pi?: { extensions?: unknown } } = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
		const extensions = packageJson.pi?.extensions;
		if (!Array.isArray(extensions)) {
			return [];
		}
		const packageRoot = resolve(packageJsonPath, "..");
		return extensions
			.filter((extensionPath): extensionPath is string => typeof extensionPath === "string")
			.map((extensionPath) => resolve(packageRoot, extensionPath));
	}

	private dedupePrompts(prompts: PromptTemplate[]): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		const seen = new Map<string, PromptTemplate>();
		const diagnostics: ResourceDiagnostic[] = [];

		for (const prompt of prompts) {
			const existing = seen.get(prompt.name);
			if (existing) {
				diagnostics.push({
					type: "collision",
					message: `name "/${prompt.name}" collision`,
					path: prompt.filePath,
					collision: {
						resourceType: "prompt",
						name: prompt.name,
						winnerPath: existing.filePath,
						loserPath: prompt.filePath,
					},
				});
			} else {
				seen.set(prompt.name, prompt);
			}
		}

		return { prompts: Array.from(seen.values()), diagnostics };
	}

	private dedupeThemes(themes: Theme[]): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		const seen = new Map<string, Theme>();
		const diagnostics: ResourceDiagnostic[] = [];

		for (const t of themes) {
			const name = t.name ?? "unnamed";
			const existing = seen.get(name);
			if (existing) {
				diagnostics.push({
					type: "collision",
					message: `name "${name}" collision`,
					path: t.sourcePath,
					collision: {
						resourceType: "theme",
						name,
						winnerPath: existing.sourcePath ?? "<builtin>",
						loserPath: t.sourcePath ?? "<builtin>",
					},
				});
			} else {
				seen.set(name, t);
			}
		}

		return { themes: Array.from(seen.values()), diagnostics };
	}

	private isUnderPath(target: string, root: string): boolean {
		const normalizedRoot = resolve(root);
		if (target === normalizedRoot) {
			return true;
		}
		const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return target.startsWith(prefix);
	}

	private isBuiltinExtensionPath(extensionPath: string): boolean {
		return extensionPath.startsWith("<builtin:");
	}

	private shouldSuppressExtensionConflict(existingOwner: string, candidateOwner: string): boolean {
		if (this.isBuiltinExtensionPath(existingOwner) || this.isBuiltinExtensionPath(candidateOwner)) {
			return true;
		}

		const existingPackageIdentity = findNearestPackageIdentity(existingOwner);
		const candidatePackageIdentity = findNearestPackageIdentity(candidateOwner);
		return existingPackageIdentity !== undefined && existingPackageIdentity.key === candidatePackageIdentity?.key;
	}

	private rebuildExtensionFlagDefaults(extensionsResult: LoadExtensionsResult): void {
		const rebuiltFlagValues = new Map<string, boolean | string>();
		const seenFlags = new Set<string>();
		for (const extension of extensionsResult.extensions) {
			for (const [flagName, flag] of extension.flags) {
				if (seenFlags.has(flagName)) {
					continue;
				}
				seenFlags.add(flagName);
				if (flag.default !== undefined) {
					rebuiltFlagValues.set(flagName, flag.default);
				}
			}
		}

		extensionsResult.runtime.flagValues = rebuiltFlagValues;
	}

	private detectExtensionConflicts(extensions: Extension[]): Array<{ path: string; message: string }> {
		const conflicts: Array<{ path: string; message: string }> = [];

		// Track which extension registered each tool and flag
		const toolOwners = new Map<string, string>();
		const flagOwners = new Map<string, string>();

		for (const ext of extensions) {
			// Check tools
			for (const toolName of ext.tools.keys()) {
				const existingOwner = toolOwners.get(toolName);
				if (existingOwner && existingOwner !== ext.path) {
					if (this.shouldSuppressExtensionConflict(existingOwner, ext.path)) {
						continue;
					}
					conflicts.push({
						path: ext.path,
						message: `Tool "${toolName}" conflicts with ${existingOwner}`,
					});
				} else {
					toolOwners.set(toolName, ext.path);
				}
			}

			// Check flags
			for (const flagName of ext.flags.keys()) {
				const existingOwner = flagOwners.get(flagName);
				if (existingOwner && existingOwner !== ext.path) {
					if (this.shouldSuppressExtensionConflict(existingOwner, ext.path)) {
						continue;
					}
					conflicts.push({
						path: ext.path,
						message: `Flag "--${flagName}" conflicts with ${existingOwner}`,
					});
				} else {
					flagOwners.set(flagName, ext.path);
				}
			}
		}

		return conflicts;
	}
}
