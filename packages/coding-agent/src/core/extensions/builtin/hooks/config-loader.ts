import { readFile } from "node:fs/promises";
import { diagnostic } from "./diagnostics.ts";
import { parseHookConfig } from "./schema.ts";
import type { HookDiagnostic, HookSourceMetadata, ParsedHookConfig } from "./types.ts";
import { projectHooksFallbackPath } from "../../../trust-gated-content.ts";

export type HookConfigFileSystem = {
	readonly readTextFile: (path: string) => string | undefined;
};

export type HookConfigLoaderOptions = {
	readonly cwd: string;
	readonly agentDir: string;
	readonly fileSystem: HookConfigFileSystem;
	readonly globalHooksPath?: string;
	readonly projectHooksPath?: string;
	readonly globalHookSourcePaths?: readonly string[];
	readonly projectHookSourcePaths?: readonly string[];
	readonly preSessionHookSourcePaths?: readonly string[];
	readonly runtimeHookSourcePaths?: readonly string[];
};

type SourceScope = HookSourceMetadata["scope"];
type SourceTiming = HookSourceMetadata["discoveredAt"];

type SourceCandidate = {
	readonly scope: SourceScope;
	readonly sourcePath: string;
	readonly discoveredAt: SourceTiming;
};

export function loadHookConfigSources(options: HookConfigLoaderOptions): ParsedHookConfig {
	const executableHandlers: ParsedHookConfig["executableHandlers"][number][] = [];
	const diagnostics: HookDiagnostic[] = [];
	let displayOrder = 0;

	for (const candidate of createSourceCandidates(options)) {
		const source: HookSourceMetadata = {
			discoveredAt: candidate.discoveredAt,
			displayOrder,
			scope: candidate.scope,
			sourcePath: candidate.sourcePath,
		};
		const loaded = loadCandidate(candidate, source, options.fileSystem);
		if (!loaded) {
			continue;
		}
		displayOrder += 1;
		executableHandlers.push(...loaded.executableHandlers);
		diagnostics.push(...loaded.diagnostics);
		if (source.discoveredAt === "runtime") {
			diagnostics.push(...runtimeSessionStartDiagnostics(loaded.executableHandlers, source));
		}
	}

	return { executableHandlers, diagnostics };
}

/** Read files asynchronously, retaining the synchronous parser's source order and diagnostics. */
export async function loadHookConfigSourcesAsync(
	options: Omit<HookConfigLoaderOptions, "fileSystem">,
): Promise<ParsedHookConfig> {
	const files = new Map<string, { text?: string; error?: unknown }>();
	const candidates = createSourceCandidates(options);
	await Promise.all(
		candidates.map(async (candidate) => {
			try {
				files.set(candidate.sourcePath, { text: await readFile(candidate.sourcePath, "utf8") });
			} catch (error) {
				files.set(candidate.sourcePath, (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { error });
			}
		}),
	);
	return loadHookConfigSources({
		...options,
		fileSystem: {
			readTextFile(path) {
				const file = files.get(path);
				if (file?.error !== undefined) throw file.error;
				return file?.text;
			},
		},
	});
}

function createSourceCandidates(options: Omit<HookConfigLoaderOptions, "fileSystem">): SourceCandidate[] {
	const candidates: SourceCandidate[] = [];
	candidates.push(fileSource("global", options.globalHooksPath ?? `${options.agentDir}/hooks.json`, "pre-session"));
	candidates.push(...fileSources("global", options.globalHookSourcePaths, "pre-session"));
	candidates.push(
		fileSource("project", options.projectHooksPath ?? projectHooksFallbackPath(options.cwd), "pre-session"),
	);
	candidates.push(...fileSources("project", options.projectHookSourcePaths, "pre-session"));
	candidates.push(...fileSources("plugin", options.preSessionHookSourcePaths, "pre-session"));
	candidates.push(...fileSources("runtime", options.runtimeHookSourcePaths, "runtime"));
	return candidates;
}

function fileSources(
	scope: SourceScope,
	paths: readonly string[] | undefined,
	discoveredAt: SourceTiming,
): SourceCandidate[] {
	if (!paths) {
		return [];
	}
	return paths.map((path) => fileSource(scope, path, discoveredAt));
}

function fileSource(scope: SourceScope, sourcePath: string, discoveredAt: SourceTiming): SourceCandidate {
	return { discoveredAt, scope, sourcePath };
}

function loadCandidate(
	candidate: SourceCandidate,
	source: HookSourceMetadata,
	fileSystem: HookConfigFileSystem,
): ParsedHookConfig | undefined {
	const text = readSourceText(candidate.sourcePath, source, fileSystem);
	if (text === undefined) {
		return undefined;
	}
	if (typeof text !== "string") {
		return text;
	}

	try {
		const parsed: unknown = JSON.parse(text);
		return parseHookConfig(parsed, source);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown JSON parse failure.";
		return {
			diagnostics: [
				diagnostic(
					{
						code: "invalid_root",
						message: `Hook source JSON is malformed: ${message}`,
						path: "$",
					},
					source,
				),
			],
			executableHandlers: [],
		};
	}
}

function readSourceText(
	sourcePath: string,
	source: HookSourceMetadata,
	fileSystem: HookConfigFileSystem,
): string | undefined | ParsedHookConfig {
	try {
		return fileSystem.readTextFile(sourcePath);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Unknown file read failure.";
		return {
			diagnostics: [
				diagnostic(
					{
						code: "invalid_root",
						message: `Hook source could not be read: ${message}`,
						path: "$",
					},
					source,
				),
			],
			executableHandlers: [],
		};
	}
}

function runtimeSessionStartDiagnostics(
	handlers: ParsedHookConfig["executableHandlers"],
	source: HookSourceMetadata,
): HookDiagnostic[] {
	if (!handlers.some((handler) => handler.event === "SessionStart")) {
		return [];
	}
	return [
		diagnostic(
			{
				code: "unsupported_event",
				event: "SessionStart",
				message: "Runtime SessionStart hooks are loaded for reload or the next session only.",
				path: "hooks.SessionStart",
				severity: "warning",
			},
			source,
		),
	];
}
