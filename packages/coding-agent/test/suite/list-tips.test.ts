import { describe, expect, it } from "vitest";
import { collectTips } from "../../src/cli/list-tips.ts";
import { TIP_DEFINITIONS } from "../../src/modes/interactive/tips/registry.ts";

describe("collectTips", () => {
	it("returns every catalog tip in order with non-empty rendered text", () => {
		const tips = collectTips();

		expect(tips.map((tip) => tip.id)).toEqual(TIP_DEFINITIONS.map((tip) => tip.id));
		for (const tip of tips) {
			expect(tip.text.trim(), tip.id).not.toBe("");
			expect(tip.text, tip.id).not.toContain("undefined");
		}
	});

	// Tip wording is prose reviewed in the catalog; the id and its command gate are what the scheduler consumes.
	it.each([
		["memory.aha-moment", "memory"],
		["fallback-chains-setting", undefined],
		["workflow-skills.init-deep", "tasks"],
		["workflow-skills.debugging", "tasks"],
		["workflow-skills.refactor", "tasks"],
		["workflow-skills.remove-ai-slops", "tasks"],
		["workflow-skills.visual-qa", "tasks"],
		["workflow-skills.report-bug", "tasks"],
		["memory.remember-command", "remember"],
		["memory.search-command", "search"],
		["memory.people-command", "people"],
		["memory.repository-command", "memory-repository"],
		["dag.one-keyword-mastery", "dag"],
		["dag.what-it-is", "dag"],
		["dag.status-view", "dag"],
	])("lists %s behind the %s command gate", (id, requiresCommand) => {
		const tip = collectTips().find((candidate) => candidate.id === id);

		expect(tip?.id).toBe(id);
		expect(tip?.requiresCommand).toBe(requiresCommand);
	});

	it("carries requiresCommand only for command-gated tips", () => {
		const tips = collectTips();
		const gated = tips.filter((tip) => tip.requiresCommand !== undefined);

		expect(gated.length).toBeGreaterThan(0);
		for (const tip of gated) {
			const definition = TIP_DEFINITIONS.find((candidate) => candidate.id === tip.id);
			expect(definition?.requiresCommand).toBe(tip.requiresCommand);
		}
		for (const tip of tips.filter((candidate) => candidate.requiresCommand === undefined)) {
			expect(TIP_DEFINITIONS.find((candidate) => candidate.id === tip.id)?.requiresCommand).toBeUndefined();
		}
	});
});
