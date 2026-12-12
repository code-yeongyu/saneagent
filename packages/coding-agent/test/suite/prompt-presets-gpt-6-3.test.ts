import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { PromptSurface } from "../../src/core/dynamic-prompt/build.ts";
import { DEEPSEEK_V41_FLASH_RULES } from "../../src/core/extensions/builtin/prompt-preset/deepseek-v4-1-flash-rules.ts";
import { GPT62_RULES } from "../../src/core/extensions/builtin/prompt-preset/gpt-6.2-rules.ts";
import {
	GPT63_RULES,
	GPT63_SECTIONS,
	type Gpt63Rule,
} from "../../src/core/extensions/builtin/prompt-preset/gpt-6.3-rules.ts";
import { hasGpt6AstraSignal } from "../../src/core/extensions/builtin/prompt-preset/matchers.ts";
import { type PromptPresetSettings, resolvePreset } from "../../src/core/extensions/builtin/prompt-preset/presets.ts";
import type { PromptRule } from "../../src/core/extensions/builtin/prompt-preset/rule-table.ts";

function createModel(id: string, provider = "openai", api: Api = "openai-responses"): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	};
}

const AUTO: PromptPresetSettings = { promptPreset: "auto" };
const SURFACES: readonly PromptSurface[] = ["terminal", "app", "chat"];
const RULES: readonly Gpt63Rule[] = GPT63_RULES;
const TOOL_BOUND = RULES.filter((rule) => rule.requiresTool !== undefined);
const SESSION_TOOLS = [
	"read",
	"apply_patch",
	"todo",
	"request_user_input",
	...TOOL_BOUND.flatMap((rule) => rule.requiresTool ?? []),
];

type RuleTablePresetName = "gpt-6.3" | "gpt-6.2" | "deepseek-v4-1-flash";

function resolveForced(presetName: RuleTablePresetName, selectedTools: readonly string[], surface: PromptSurface) {
	const preset = resolvePreset(
		createModel(presetName),
		{ promptPreset: presetName },
		{
			cwd: "/repo",
			selectedTools: [...selectedTools],
			toolSnippets: { read: "READ_SNIPPET" },
			promptGuidelines: ["GUIDELINE_SENTINEL"],
			contextFiles: [],
			skills: [],
			surface,
		},
	);
	if (!preset) throw new Error(`expected ${presetName} to resolve`);
	return preset;
}

function render(selectedTools: readonly string[], surface: PromptSurface): string {
	return resolveForced("gpt-6.3", selectedTools, surface).prompt;
}

function sectionsOf(prompt: string): Map<string, string> {
	const sections = new Map<string, string>();
	for (const part of prompt.split(/^## /m).slice(1)) {
		const breakIndex = part.indexOf("\n");
		sections.set(part.slice(0, breakIndex).trim(), part.slice(breakIndex + 1));
	}
	return sections;
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

// senpi#8563: GPT-6.3 Astra resolves to its own preset ahead of the 6.2 and GPT-6 family signals; the
// other 6.3 tiers keep the family preset.
describe("GPT-6.3 prompt preset", () => {
	it.each([
		{ id: "gpt-6.3-astra", provider: "openai", api: "openai-responses" as const },
		{ id: "gpt-6.3-astra-fast", provider: "chatgpt-subscription", api: "openai-codex-responses" as const },
		{ id: "openai/gpt-6.3-astra", provider: "openrouter", api: "openai-completions" as const },
		{ id: "openai/gpt-6.3-astra-fast", provider: "vercel-ai-gateway", api: "anthropic-messages" as const },
		{ id: "openai-gpt-63-astra", provider: "venice", api: "openai-completions" as const },
		{ id: "GPT-6.3-Astra", provider: "custom", api: "openai-responses" as const },
	])("resolves $provider/$id to gpt-6.3", ({ id, provider, api }) => {
		expect(resolvePreset(createModel(id, provider, api), AUTO)?.name).toBe("gpt-6.3");
	});

	it("resolves the display name GPT-6.3 Astra when the id carries no family", () => {
		const model: Model<Api> = { ...createModel("default-model", "custom"), name: "GPT-6.3 Astra" };
		expect(resolvePreset(model, AUTO)?.name).toBe("gpt-6.3");
	});

	it.each([
		{ id: "gpt-6.3-sol", preset: "gpt-6-astra" },
		{ id: "gpt-6.3-luna-fast", preset: "gpt-6-astra" },
		{ id: "gpt-6.2-astra", preset: "gpt-6.2" },
		{ id: "gpt-6.33-astra", preset: "gpt-6-astra" },
	])("keeps $id on $preset", ({ id, preset }) => {
		expect(resolvePreset(createModel(id), AUTO)?.name).toBe(preset);
	});

	it.each(["gpt-6.3-astra", "gpt-6.3-astra-fast"])("keeps the goal continuation's Astra signal on %s", (id) => {
		expect(hasGpt6AstraSignal(id)).toBe(true);
	});
});

// senpi#8563: the core is the preset's own rule table, rendered once per rule under the section that owns it.
describe("GPT-6.3 core", () => {
	it.each(SURFACES)("renders each rule of the %s surface once, under its own section", (surface) => {
		const prompt = render(SESSION_TOOLS, surface);
		const sections = sectionsOf(prompt);

		for (const rule of RULES) {
			const expected = rule.surfaces === undefined || rule.surfaces.includes(surface) ? 1 : 0;
			expect(occurrences(prompt, rule.directive), rule.id).toBe(expected);
			expect(occurrences(sections.get(rule.section) ?? "", rule.directive), `${rule.id} in ${rule.section}`).toBe(
				expected,
			);
		}
		expect([...sections.keys()]).toEqual([...GPT63_SECTIONS, "Tool Guidelines"]);
	});

	it("renders a tool-bound rule for any one of its tools and drops it without them", () => {
		expect(TOOL_BOUND.length).toBeGreaterThan(0);
		const unbound = render(["read", "apply_patch"], "terminal");

		for (const rule of TOOL_BOUND) {
			expect(occurrences(unbound, rule.directive), `${rule.id} without its tools`).toBe(0);
			for (const tool of rule.requiresTool ?? []) {
				expect(occurrences(render(["read", tool], "terminal"), rule.directive), `${rule.id} with ${tool}`).toBe(1);
			}
		}
	});

	it("renders the same core with or without the task tool", () => {
		expect(TOOL_BOUND.some((rule) => rule.requiresTool?.includes("task"))).toBe(false);
		expect(render([...SESSION_TOOLS, "task"], "terminal")).toBe(render(SESSION_TOOLS, "terminal"));
	});

	it("keeps the guidelines and renders no tool list", () => {
		const sections = sectionsOf(render(SESSION_TOOLS, "terminal"));

		expect(sections.get("Tool Guidelines")).toContain("GUIDELINE_SENTINEL");
		expect(sections.has("Available Tools")).toBe(false);
		expect([...sections.values()].join("\n")).not.toContain("READ_SNIPPET");
	});

	// The emphasis budget of this core: no bold, no capitalized emphasis, and "Never" only for the
	// invariants (the limits and the refusal rule).
	it("spends no emphasis outside the limits and the refusal rule", () => {
		for (const rule of RULES) {
			expect(rule.directive, rule.id).not.toMatch(/\*\*|\b[A-Z]{3,}\b|\p{Extended_Pictographic}/u);
			const invariant = rule.section === "Limits" || rule.id === "refusal-is-final";
			expect(/\bNever\b/.test(rule.directive), rule.id).toBe(invariant);
		}
	});
});

// senpi#8563: a rule-table preset reports the ids it rendered, so a host can ask whether the core states a
// rule (such as `refusal-is-final`) without comparing its text.
describe("rendered rule ids", () => {
	const TABLES: readonly (readonly [RuleTablePresetName, readonly PromptRule<string>[]])[] = [
		["gpt-6.3", GPT63_RULES],
		["gpt-6.2", GPT62_RULES],
		["deepseek-v4-1-flash", DEEPSEEK_V41_FLASH_RULES],
	];

	it.each(TABLES)("%s reports exactly the rules its prompt renders", (presetName, rules) => {
		for (const surface of SURFACES) {
			for (const tools of [["read"], SESSION_TOOLS]) {
				const preset = resolveForced(presetName, tools, surface);
				const rendered = rules.filter((rule) => preset.prompt.includes(rule.directive)).map((rule) => rule.id);

				expect(preset.renderedRuleIds, `${surface} ${tools.join(",")}`).toEqual(rendered);
				expect(preset.renderedRuleIds).toContain("refusal-is-final");
			}
		}
	});

	it("reports no rule ids for a preset without a rule table", () => {
		expect(resolvePreset(createModel("gpt-6-astra"), AUTO)?.renderedRuleIds).toBeUndefined();
	});
});
