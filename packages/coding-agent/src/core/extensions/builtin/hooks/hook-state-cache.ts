import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../../../config.ts";
import type { ExtensionContext, LoadedHookSources } from "../../types.ts";
import { loadHookConfigSources } from "./config-loader.ts";
import { emptyHookTrustState } from "./trust.ts";
import { readHookTrustStateJson } from "./trust-state-json.ts";
import { FileHookStateStorage } from "./trust-storage.ts";
import type { ExecutableHookHandler, HookTrustEntry, HookTrustState, ParsedHookConfig } from "./types.ts";

export interface HooksSyncFs {
	readonly existsSync: (path: string) => boolean;
	readonly statSync: (path: string) => { readonly mtimeMs: number; readonly size: number } | undefined;
	readonly readFileSync: (path: string) => string | undefined;
}

export interface HookRuntimeSnapshot {
	readonly parsed: ParsedHookConfig;
	/** The project's own handlers an untrusted folder held back from `parsed`: what the person is told did not run. */
	readonly heldBack: readonly ExecutableHookHandler[];
	readonly trust: HookTrustState;
	readonly storage: FileHookStateStorage;
	/** The trust decision the snapshot was built under. */
	readonly projectTrusted: boolean;
}

export interface HookStateCache {
	refreshIfChanged(ctx: ExtensionContext): HookRuntimeSnapshot;
	beginTurn(ctx: ExtensionContext): HookRuntimeSnapshot;
	forToolEvent(ctx: ExtensionContext): HookRuntimeSnapshot;
	endTurn(): void;
	invalidate(): void;
}

function createDefaultHooksSyncFs(): HooksSyncFs {
	return {
		existsSync: (path) => existsSync(path),
		statSync: (path) => {
			try {
				const stat = statSync(path);
				return { mtimeMs: stat.mtimeMs, size: stat.size };
			} catch {
				return undefined;
			}
		},
		readFileSync: (path) => (existsSync(path) ? readFileSync(path, "utf-8") : undefined),
	};
}

export function fallbackHookSources(cwd: string): LoadedHookSources {
	return {
		agentDir: cwd,
		cwd,
		globalHookSourcePaths: [],
		globalHooksPath: join(cwd, "hooks.json"),
		preSessionHookSourcePaths: [],
		projectHookSourcePaths: [],
		projectHooksPath: join(cwd, CONFIG_DIR_NAME, "hooks.json"),
		runtimeHookSourcePaths: [],
	};
}

/**
 * The handlers an untrusted folder may run: none of its own. Project-scope handlers are dropped (with their diagnostics
 * kept), so no hook trust entry, global or project, can vouch for a hook the folder's trust decision has not allowed.
 */
export function withoutUntrustedProjectHandlers(parsed: ParsedHookConfig, projectTrusted: boolean): ParsedHookConfig {
	if (projectTrusted) return parsed;
	return {
		...parsed,
		executableHandlers: parsed.executableHandlers.filter((handler) => handler.source.scope !== "project"),
	};
}

export function mergeTrustStates(globalState: HookTrustState, projectState: HookTrustState): HookTrustState {
	return { version: 1, hooks: { ...globalState.hooks, ...projectState.hooks } };
}

export function createHookStateCache(options: { readonly fs?: HooksSyncFs } = {}): HookStateCache {
	const fs = options.fs ?? createDefaultHooksSyncFs();
	const customFs = options.fs !== undefined;
	const warnedMissingSources = new Set<string>();
	let cachedKey: string | undefined;
	let cachedSnapshot: HookRuntimeSnapshot | undefined;
	let turnSnapshot: HookRuntimeSnapshot | undefined;

	const filterMissingTrustSources = (trust: HookTrustState, ctx: ExtensionContext): HookTrustState => {
		const retained: Record<string, HookTrustEntry> = {};
		const newlyMissing: string[] = [];
		for (const [id, entry] of Object.entries(trust.hooks)) {
			const sourcePath = entry.sourcePath;
			const isInline = sourcePath.startsWith("<") && sourcePath.endsWith(">");
			if (isInline || fs.existsSync(sourcePath)) {
				retained[id] = entry;
				continue;
			}
			if (!warnedMissingSources.has(sourcePath)) {
				warnedMissingSources.add(sourcePath);
				newlyMissing.push(sourcePath);
			}
		}
		if (newlyMissing.length > 0) {
			const message = `[hooks] Ignored ${newlyMissing.length} trust entry source(s) whose file no longer exists.`;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(message);
		}
		return { version: trust.version, hooks: retained };
	};

	const refreshIfChanged = (ctx: ExtensionContext): HookRuntimeSnapshot => {
		const sources = ctx.getLoadedHookSources?.() ?? fallbackHookSources(ctx.cwd);
		const projectTrusted = ctx.isProjectTrusted();
		const key = buildFingerprint(sources, projectTrusted, fs);
		if (cachedSnapshot !== undefined && cachedKey === key) {
			return cachedSnapshot;
		}
		const loaded = loadHookConfigSources({
			agentDir: sources.agentDir,
			cwd: sources.cwd,
			fileSystem: {
				readTextFile(path) {
					return fs.readFileSync(path);
				},
			},
			globalHookSourcePaths: sources.globalHookSourcePaths,
			globalHooksPath: sources.globalHooksPath,
			globalSettingsHooks: sources.globalSettingsHooks,
			preSessionHookSourcePaths: sources.preSessionHookSourcePaths,
			projectHookSourcePaths: sources.projectHookSourcePaths,
			projectHooksPath: sources.projectHooksPath,
			projectSettingsHooks: sources.projectSettingsHooks,
			runtimeHookSourcePaths: sources.runtimeHookSourcePaths,
		});
		const parsed = withoutUntrustedProjectHandlers(loaded, projectTrusted);
		const storage = new FileHookStateStorage({ agentDir: sources.agentDir, cwd: sources.cwd });
		const globalTrust = customFs
			? readHookTrustStateJson(fs.readFileSync(join(sources.agentDir, "hooks-state.json")))
			: storage.read("global");
		const projectTrust = !projectTrusted
			? emptyHookTrustState()
			: customFs
				? readHookTrustStateJson(fs.readFileSync(join(sources.cwd, CONFIG_DIR_NAME, "hooks-state.json")))
				: storage.read("project");
		const rawTrust = mergeTrustStates(globalTrust, projectTrust);
		const trust = filterMissingTrustSources(rawTrust, ctx);
		const heldBack = loaded.executableHandlers.filter((handler) => !parsed.executableHandlers.includes(handler));
		const snapshot: HookRuntimeSnapshot = { parsed, heldBack, trust, storage, projectTrusted };
		cachedKey = key;
		cachedSnapshot = snapshot;
		return snapshot;
	};

	return {
		refreshIfChanged,
		beginTurn(ctx) {
			const snapshot = refreshIfChanged(ctx);
			turnSnapshot = snapshot;
			return snapshot;
		},
		forToolEvent(ctx) {
			if (turnSnapshot === undefined) return refreshIfChanged(ctx);
			// A turn keeps its snapshot, except that a trust withdrawn during it drops the project's handlers at once.
			if (turnSnapshot.projectTrusted && !ctx.isProjectTrusted()) turnSnapshot = refreshIfChanged(ctx);
			return turnSnapshot;
		},
		endTurn() {
			turnSnapshot = undefined;
		},
		invalidate() {
			cachedKey = undefined;
			cachedSnapshot = undefined;
			turnSnapshot = undefined;
		},
	};
}

function buildFingerprint(sources: LoadedHookSources, projectTrusted: boolean, fs: HooksSyncFs): string {
	const groups: ReadonlyArray<readonly [string, readonly string[]]> = [
		[
			"global",
			[sources.globalHooksPath ?? join(sources.agentDir, "hooks.json"), ...(sources.globalHookSourcePaths ?? [])],
		],
		[
			"project",
			[
				sources.projectHooksPath ?? join(sources.cwd, CONFIG_DIR_NAME, "hooks.json"),
				...(sources.projectHookSourcePaths ?? []),
			],
		],
		["preSession", sources.preSessionHookSourcePaths ?? []],
		["runtime", sources.runtimeHookSourcePaths ?? []],
		[
			"trust",
			[
				join(sources.agentDir, "hooks-state.json"),
				...(projectTrusted ? [join(sources.cwd, CONFIG_DIR_NAME, "hooks-state.json")] : []),
			],
		],
	];
	const parts: string[] = [sources.agentDir, sources.cwd, String(projectTrusted)];
	for (const [group, paths] of groups) {
		parts.push(`group:${group}`);
		for (const path of paths) {
			const stat = fs.statSync(path);
			parts.push(stat === undefined ? `${path}:missing` : `${path}:${stat.mtimeMs}:${stat.size}`);
		}
	}
	if (sources.globalSettingsHooks !== undefined) parts.push(`g:${JSON.stringify(sources.globalSettingsHooks)}`);
	if (sources.projectSettingsHooks !== undefined) parts.push(`p:${JSON.stringify(sources.projectSettingsHooks)}`);
	return parts.join("\0");
}
