import { describe, expect, it } from "vitest";
import { generateFromModelsDev } from "./json-model-generation-fixture.ts";

// Contract (senpi 2026.10.21-1): a model models.dev marks deprecated stays in the catalog, labeled `deprecated`,
// when the previous catalog already shipped it, so a user on it keeps a working model. A deprecated model the
// catalog never shipped is not added, and a model models.dev no longer lists at all drops out.
const upstreamModel = {
	tool_call: true,
	reasoning: false,
	modalities: { input: ["text"], output: ["text"] },
	cost: { input: 1, output: 2 },
	limit: { context: 128_000, output: 8_192 },
};

function shippedRow(id: string) {
	return { id, name: id, provider: "github-copilot", api: "openai-completions" };
}

describe("upstream-deprecated models", () => {
	const generated = generateFromModelsDev({
		provider: "github-copilot",
		modelsDev: {
			"github-copilot": {
				models: {
					"fixture-retiring": { ...upstreamModel, name: "Retiring", status: "deprecated" },
					"fixture-current": { ...upstreamModel, name: "Current" },
					"fixture-never-shipped": { ...upstreamModel, name: "Never shipped", status: "deprecated" },
				},
			},
		},
		shipped: {
			"openai-completions": {
				"chat:fixture-retiring": shippedRow("fixture-retiring"),
				"chat:fixture-current": shippedRow("fixture-current"),
				"chat:fixture-gone": shippedRow("fixture-gone"),
			},
		},
	});

	it("keeps a shipped GitHub Copilot model that models.dev deprecated, labeled deprecated", () => {
		expect(generated["fixture-retiring"]?.deprecated).toBe(true);
	});

	it("leaves current models unlabeled", () => {
		expect(generated["fixture-current"]).toBeDefined();
		expect(generated["fixture-current"]?.deprecated).toBeUndefined();
	});

	it("does not add a deprecated model the catalog never shipped", () => {
		expect(generated["fixture-never-shipped"]).toBeUndefined();
	});

	it("drops a shipped model models.dev no longer lists", () => {
		expect(generated["fixture-gone"]).toBeUndefined();
	});
});
