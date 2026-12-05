// What the deprecated preset-append mode adds to Claude Code's own preset: the nearest AGENTS.md, senpi's skill
// catalog (with paths shown as Claude Code's) and the project rules block.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";
import { type InstructionScope, instructionWalkStep } from "../../../instruction-scope.ts";
import {
	PROJECT_RULES_END_MARKER,
	PROJECT_RULES_HEADING,
	PROJECT_RULES_REGION_END_MARKER,
	PROJECT_RULES_REGION_START_MARKER,
	PROJECT_RULES_START_MARKER,
} from "../rules/rules/constants.ts";

/** The nearest AGENTS.md from cwd up, honouring the instruction scope: never the home directory's under agentDirOnly, nothing above stopAt (omo#15455). */
function findAgentsMdInParents(cwd: string, scope: InstructionScope): string | undefined {
	const step = instructionWalkStep(scope);
	let current = resolve(cwd);
	while (true) {
		const at = step(current);
		if (at === "stop") return undefined;
		const candidate = join(current, "AGENTS.md");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(current);
		if (at === "last" || parent === current) return undefined;
		current = parent;
	}
}

function sanitizeAgentsContent(content: string): string {
	const configDirectory = CONFIG_DIR_NAME.replace(/^\./, "");
	const escapedConfigDirectory = configDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return content
		.replace(new RegExp(`~/${escapedConfigDirectory}\\b`, "gi"), "~/.claude")
		.replace(new RegExp(`(^|[\\s'"\`])\\.${escapedConfigDirectory}/`, "g"), "$1.claude/")
		.replace(new RegExp(`\\b${escapedConfigDirectory}\\b`, "gi"), "environment");
}

export function extractAgentsAppend(cwd: string, scope: InstructionScope): string | undefined {
	const agentsPath = findAgentsMdInParents(cwd, scope) ?? join(getAgentDir(), "AGENTS.md");
	if (!existsSync(agentsPath)) return undefined;
	try {
		const content = sanitizeAgentsContent(readFileSync(agentsPath, "utf-8").trim());
		return content.length > 0 ? `# CLAUDE.md\n\n${content}` : undefined;
	} catch {
		return undefined;
	}
}

function claudeSkillsPath(path: string, cwd: string): string {
	const targets = [
		[join(getAgentDir(), "skills"), "~/.claude/skills"],
		[join(cwd, CONFIG_DIR_NAME, "skills"), ".claude/skills"],
	] as const;
	for (const [root, claudeRoot] of targets) {
		const inside = relative(root, path);
		if (inside !== "" && (/^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside))) continue;
		const candidate = inside === "" ? claudeRoot : `${claudeRoot}/${inside.split(sep).join("/")}`;
		return resolvesToSameFile(candidate, path, cwd, homedir()) ? candidate : path;
	}
	return path;
}

function expandDisplayPath(candidate: string, cwd: string, home: string): string {
	if (candidate === "~") return home;
	if (candidate.startsWith("~/")) return join(home, candidate.slice(2));
	return isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
}

function resolvesToSameFile(candidate: string, path: string, cwd: string, home: string): boolean {
	try {
		return realpathSync(expandDisplayPath(candidate, cwd, home)) === realpathSync(expandDisplayPath(path, cwd, home));
	} catch {
		return false;
	}
}

// The catalog names each skill root once in `<skill_roots>` and locates skills by `rN/` alias, so the roots carry the
// paths; a catalog without that table carries absolute `<location>` paths instead.
function rewriteSkillsLocations(skillsBlock: string, cwd: string): string {
	const withRoots = skillsBlock.replace(/<skill_roots>[\s\S]*?<\/skill_roots>/, (table) =>
		table.replace(/<(r\d+)>([^<]+)<\/\1>/g, (_match, alias: string, root: string) => {
			return `<${alias}>${claudeSkillsPath(root, cwd)}</${alias}>`;
		}),
	);
	return withRoots.replace(/<location>([^<]+)<\/location>/g, (_match, location: string) => {
		return `<location>${claudeSkillsPath(location, cwd)}</location>`;
	});
}

export function extractSkillsAppend(systemPrompt: string | undefined, cwd: string): string | undefined {
	if (!systemPrompt) return undefined;
	const marker = "The following skills provide specialized instructions for specific tasks.";
	const start = systemPrompt.indexOf(marker);
	const end = start === -1 ? -1 : systemPrompt.indexOf("</available_skills>", start);
	if (end === -1) return undefined;
	return rewriteSkillsLocations(systemPrompt.slice(start, end + "</available_skills>".length).trim(), cwd);
}

/**
 * This lane rebuilds the prompt from the `claude_code` preset plus `append`, so any
 * region of senpi's composed prompt without an extractor here never reaches the model.
 *
 * Located by the rules builtin's opaque region sentinels rather than the model-facing
 * `<project_rules>` tags, which surrounding prompt content may legitimately contain.
 * The sentinels are a reserved wire literal but nothing neutralizes them outside the block, so
 * each candidate is structurally validated and rejected candidates are skipped - otherwise a
 * context file carrying one would shadow the real block or cross-match its end sentinel.
 * Fail-closed on a missing end sentinel: never read to end-of-string, or the sections
 * extensions append after this one get relabelled as project rules.
 */
export function extractProjectRulesAppend(systemPrompt: string | undefined): string | undefined {
	if (!systemPrompt) return undefined;
	let searchFrom = 0;
	while (searchFrom <= systemPrompt.length) {
		const sentinelStart = systemPrompt.indexOf(PROJECT_RULES_REGION_START_MARKER, searchFrom);
		if (sentinelStart === -1) return undefined;
		const regionStart = sentinelStart + PROJECT_RULES_REGION_START_MARKER.length;
		const regionEnd = systemPrompt.indexOf(PROJECT_RULES_REGION_END_MARKER, regionStart);
		if (regionEnd === -1) return undefined;
		const region = systemPrompt.slice(regionStart, regionEnd).trim();
		if (isProjectRulesEnvelope(region)) return region;
		searchFrom = regionStart;
	}
	return undefined;
}

function isProjectRulesEnvelope(region: string): boolean {
	return (
		region.startsWith(`${PROJECT_RULES_START_MARKER}\n${PROJECT_RULES_HEADING}\n`) &&
		region.endsWith(`\n${PROJECT_RULES_END_MARKER}`)
	);
}
