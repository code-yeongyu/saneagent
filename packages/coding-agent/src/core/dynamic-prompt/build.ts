import type { Skill } from "../skills.ts";
import { formatSkillsForPrompt } from "../skills.ts";
import { buildHandoffSection } from "./handoff.ts";
import { buildIdentitySection } from "./identity.ts";
import { buildIntentGate } from "./intent-gate.ts";
import { buildPoliciesSection } from "./policies.ts";
import { buildStyleSection } from "./style.ts";
import { categorizeTools } from "./tool-categorization.ts";
import { buildToolSection } from "./tool-section.ts";
import type { AvailableTool, PromptSurface, SharedSections } from "./types.ts";
import { buildVerificationSection } from "./verification.ts";
import { buildWorkingTaskSection } from "./working-task.ts";
import { buildWorkstationSection, type WorkstationDialect } from "./workstation.ts";

export { type PromptSurface, type SharedSections, type TerminalOrApp, terminalOrApp } from "./types.ts";

const PROMPT_SURFACE_ENV_VAR = "SENPI_PROMPT_SURFACE";

/** `SENPI_PROMPT_SURFACE=app` or `=chat` selects that surface; unset or any other value is the terminal. */
export function resolvePromptSurface(env: Readonly<Record<string, string | undefined>>): PromptSurface {
	const value = env[PROMPT_SURFACE_ENV_VAR];
	return value === "app" || value === "chat" ? value : "terminal";
}

/** Context handed to a `corePrompt` override so it can reuse the dynamic pieces. */
export interface DynamicPromptCoreContext {
	tools: AvailableTool[];
	surface: PromptSurface;
	appName?: string;
	/** Rendered "## Available Tools" (+ "## Tool Guidelines") section; empty when it has nothing to list. */
	toolSection: string;
	/** The wording the shared section builders render for this prompt (senpi#5665). */
	sharedSections: SharedSections;
	/**
	 * True when the session can search through a provider-native search tool
	 * added to the request (e.g. Anthropic-native web search), even when the
	 * builtin `web_search` tool is not among the active tools (senpi#2935).
	 */
	nativeSearchAvailable?: boolean;
}

/** Tool snippets and guidelines as the pre-diet prompt listed them, rendered for `sharedSections: "full"`. */
export interface FullToolPrompt {
	/** Every contributing tool's snippet, including tools whose schema description the model already reads. */
	toolSnippets: Record<string, string>;
	/** Each tool's `fullPromptGuidelines`, else its `promptGuidelines`. */
	promptGuidelines: string[];
}

export interface BuildDynamicSystemPromptOptions {
	/** Observe the parts from this exact render without composing the prompt again. */
	onParts?: (parts: readonly DynamicSystemPromptPart[]) => void;
	/** Loader replacement and additions, assembled here with the same separators as the session. */
	customPrompt?: string;
	appendSystemPrompt?: string;
	/** Host identity; omitted preserves the Native runtime's configured brand. */
	appName?: string;
	/**
	 * Session working directory. Not rendered: cwd and date reach the model as an
	 * append-only environment-context message so this prompt stays byte-stable
	 * across days and directories (senpi#2093).
	 */
	cwd: string;
	selectedTools: string[];
	/**
	 * Whether a provider-native search tool is available for this session
	 * (e.g. Anthropic-native web search added to the request), even when the
	 * builtin `web_search` tool is not selected (senpi#2935). Presets that
	 * gate search wording on the builtin tool read this as a second signal.
	 */
	nativeSearchAvailable?: boolean;
	/** One-line snippets, listed under "## Available Tools" for selected tools; pass none for a tool whose schema description the model already sees. */
	toolSnippets: Record<string, string>;
	promptGuidelines: string[];
	/** Tool contributions for `sharedSections: "full"`; without it the full render uses `toolSnippets`/`promptGuidelines`. */
	fullToolPrompt?: FullToolPrompt;
	/**
	 * Wording of the shared section builders: `full` renders their text from before the senpi#5335 diet,
	 * `diet` (the default) the slimmed text. A prompt preset declares it (senpi#5665).
	 */
	sharedSections?: SharedSections;
	contextFiles: Array<{ path: string; content: string; scope?: "user" }>;
	skills: Skill[];
	tuningSection?: string;
	/**
	 * Replaces the default core sections (identity through style) with a
	 * model-specific full rewrite. Tool section, tuning, context files, skills,
	 * and workstation assembly stay in this builder.
	 */
	corePrompt?: (context: DynamicPromptCoreContext) => string;
	/**
	 * Wording dialect for the workstation execution-context instruction.
	 * Presets pass their model family; the fallback prompt uses `default`
	 * (maximum emphasis).
	 */
	workstationDialect?: WorkstationDialect;
	/**
	 * Where replies render. `app` (a chat UI host) drops the visible routing line and keeps
	 * tool and hook feedback with the agent; `chat` (a chat bridge) also drops the handoff block and
	 * ledger lines; omitted means `terminal`.
	 */
	surface?: PromptSurface;
}

export interface DynamicSystemPromptPart {
	readonly name: string;
	readonly source?: string;
	/** Includes its separators: joining every text with "" is the exact provider prompt. */
	readonly text: string;
}

const USER_INSTRUCTIONS_HEADER =
	"\n\n## User Instructions\n\nThe user's own instruction files (below) are standing instructions from the user. They override the default working style above, including whether, when, and how to ask the user questions; only an explicit instruction in the current conversation outranks them.\n\n";

const PROJECT_CONTEXT_HEADER =
	"\n\n## Project Context\n\nProject instruction files (below, and in [Directory Context: ...] blocks injected during reads) apply to work under their directory and override the default working style above, including whether, when, and how to ask the user questions; deeper files win on conflict; explicit user instructions override.\n\n";

export function buildDynamicSystemPromptParts(options: BuildDynamicSystemPromptOptions): DynamicSystemPromptPart[] {
	if (options.customPrompt !== undefined) {
		return [
			{ name: "custom_prompt", source: "loader", text: options.customPrompt },
			...(options.appendSystemPrompt === undefined
				? []
				: [{ name: "append_system_prompt", source: "loader", text: `\n\n${options.appendSystemPrompt}` }]),
		];
	}
	const tools = categorizeTools(options.selectedTools);
	const sharedSections = options.sharedSections ?? "diet";
	const toolPrompt = sharedSections === "full" ? options.fullToolPrompt : undefined;

	const toolSection = buildToolSection({
		tools,
		toolSnippets: toolPrompt?.toolSnippets ?? options.toolSnippets,
		promptGuidelines: toolPrompt?.promptGuidelines ?? options.promptGuidelines,
		sharedSections,
	});

	const surface = options.surface ?? "terminal";
	const sections = options.corePrompt
		? [
				options.corePrompt({
					tools,
					toolSection,
					surface,
					appName: options.appName,
					sharedSections,
					nativeSearchAvailable: options.nativeSearchAvailable,
				}),
			]
		: [
				buildIdentitySection(options.appName, sharedSections),
				"",
				buildIntentGate({ tools, surface, sharedSections }),
				"",
				buildWorkingTaskSection({ sharedSections }),
				"",
				buildVerificationSection({ surface, sharedSections }),
				"",
				...(toolSection ? [toolSection, ""] : []),
				buildPoliciesSection({ sharedSections }),
				"",
				buildHandoffSection({ surface, sharedSections }),
				"",
				buildStyleSection({ surface, sharedSections }),
			];

	const parts: DynamicSystemPromptPart[] = [{ name: "core", source: "dynamic-prompt", text: sections.join("\n") }];
	const tuning = options.tuningSection?.trim();
	if (tuning) {
		parts.push({ name: "tuning", source: "prompt-preset", text: `\n\n${tuning}` });
	}

	// Instruction files outrank the core's and presets' default working style, asking included.
	const userFiles = options.contextFiles.filter((file) => file.scope === "user");
	const projectFiles = options.contextFiles.filter((file) => file.scope !== "user");
	const contextGroups = [
		{ files: userFiles, header: USER_INSTRUCTIONS_HEADER },
		{ files: projectFiles, header: PROJECT_CONTEXT_HEADER },
	].filter((group) => group.files.length > 0);
	for (const group of contextGroups) {
		parts.push({ name: "project_context", source: "dynamic-prompt", text: group.header });
		for (const [index, file] of group.files.entries()) {
			const text = `### ${file.path}\n\n${file.content.trimEnd()}`;
			parts.push({
				name: "project_context",
				source: file.path,
				text: index === group.files.length - 1 ? text.trimEnd() : `${text}\n\n`,
			});
		}
	}

	const skillsSection = formatSkillsForPrompt(options.skills);
	if (skillsSection) {
		parts.push({ name: "skills", source: "skills", text: `\n${skillsSection}` });
	}

	parts.push({
		name: "workstation",
		source: "dynamic-prompt",
		text: `\n\n${buildWorkstationSection({
			selectedTools: options.selectedTools,
			dialect: options.workstationDialect ?? "default",
		})}`,
	});
	if (options.appendSystemPrompt !== undefined) {
		parts.push({ name: "append_system_prompt", source: "loader", text: `\n\n${options.appendSystemPrompt}` });
	}
	return parts;
}

export function buildDynamicSystemPrompt(options: BuildDynamicSystemPromptOptions): string {
	const parts = buildDynamicSystemPromptParts(options);
	options.onParts?.(parts);
	return parts.map((part) => part.text).join("");
}
