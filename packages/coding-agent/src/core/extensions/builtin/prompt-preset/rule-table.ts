// The renderer the rule-table presets share (gpt-6.3, gpt-6.2, deepseek-v4-1-flash): each preset owns its
// rule data, and this file turns a table into the core and reports which rules it rendered, so a host can
// ask whether a preset's core states a rule (for example `refusal-is-final`) without matching its text.

import {
	type BuildDynamicSystemPromptOptions,
	buildDynamicSystemPrompt,
	type DynamicPromptCoreContext,
	type PromptSurface,
} from "../../../dynamic-prompt/build.ts";

export interface PromptRule<Section extends string> {
	readonly id: string;
	readonly section: Section;
	readonly directive: string;
	/** Rendered only when the session has one of these tools; absent means always. */
	readonly requiresTool?: readonly string[];
	/** Rendered only on these surfaces; absent means every surface. */
	readonly surfaces?: readonly PromptSurface[];
}

export interface RuleTable<Section extends string> {
	readonly rules: readonly PromptRule<Section>[];
	readonly sections: readonly Section[];
	/** Sections rendered as a "- " list; every other section renders one paragraph per rule. */
	readonly listSections: readonly Section[];
	/** The sentence the core opens with, given the host's app name. */
	readonly opening: (appName: string) => string;
}

export interface RuleTablePrompt {
	readonly prompt: string;
	readonly renderedRuleIds: readonly string[];
}

function activeRules<Section extends string>(
	table: RuleTable<Section>,
	toolNames: readonly string[],
	surface: PromptSurface,
): readonly PromptRule<Section>[] {
	return table.rules.filter((rule) => {
		const hasTool = rule.requiresTool === undefined || rule.requiresTool.some((name) => toolNames.includes(name));
		return hasTool && (rule.surfaces === undefined || rule.surfaces.includes(surface));
	});
}

function renderCore<Section extends string>(
	table: RuleTable<Section>,
	rules: readonly PromptRule<Section>[],
	context: DynamicPromptCoreContext,
	appName: string,
): string {
	const sections = table.sections.flatMap((section) => {
		const directives = rules.filter((rule) => rule.section === section).map((rule) => rule.directive);
		// A section whose rules are all bound to tools the session lacks renders nothing.
		if (directives.length === 0) return [];
		const body = table.listSections.includes(section)
			? directives.map((directive) => `- ${directive}`).join("\n")
			: directives.join("\n\n");
		return [`## ${section}\n\n${body}`];
	});
	// Only the guidelines: the provider request carries every tool schema, so the core renders no tool list.
	const guidelinesAt = context.toolSection.indexOf("## Tool Guidelines");
	if (guidelinesAt !== -1) sections.push(context.toolSection.slice(guidelinesAt));

	return `${table.opening(appName)}\n\n${sections.join("\n\n")}`;
}

export function buildRuleTablePrompt<Section extends string>(
	options: BuildDynamicSystemPromptOptions,
	table: RuleTable<Section>,
	defaultAppName: string,
): RuleTablePrompt {
	let renderedRuleIds: readonly string[] = [];
	const prompt = buildDynamicSystemPrompt({
		...options,
		corePrompt: (context) => {
			const rules = activeRules(
				table,
				context.tools.map((tool) => tool.name),
				context.surface,
			);
			renderedRuleIds = rules.map((rule) => rule.id);
			return renderCore(table, rules, context, context.appName ?? defaultAppName);
		},
		workstationDialect: "codex",
	});
	return { prompt, renderedRuleIds };
}
