import { expect, it } from "vitest";
import { getBuiltinModels } from "../src/providers/all.ts";
import { catalogModel } from "./catalog-models.ts";

// Models are picked by capability so the daily catalog refresh can retire ids (senpi#2584). Coding Plan
// prices come from the regenerated z.ai catalog (packages/ai/scripts/generate-models.ts): a Coding Plan
// model carries the z.ai API price of the same id, and zero when the API has no price for it.

it("exposes a vision model on the China Coding Plan catalog", () => {
	const model = catalogModel(
		"zai-coding-cn",
		"openai-completions",
		(m) => m.input.includes("image"),
		"text+image input",
	);

	expect(model).toMatchObject({
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	const globalCosts = new Map(getBuiltinModels("zai").map((model) => [model.id, model.cost]));
	const shared = getBuiltinModels("zai-coding-cn").filter((model) => globalCosts.has(model.id));

	expect(shared.some((model) => model.cost.input > 0 && model.cost.output > 0)).toBe(true);
	for (const model of shared) {
		expect(model.cost, model.id).toEqual(globalCosts.get(model.id));
	}
});

it("keeps zero costs for Coding Plan models without a matching API price", () => {
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const highspeed = [...getBuiltinModels("zai"), ...getBuiltinModels("zai-coding-cn")].filter((model) =>
		model.id.endsWith("-highspeed"),
	);

	expect(highspeed.length).toBeGreaterThan(0);
	for (const model of highspeed) {
		expect(model.cost, `${model.provider}/${model.id}`).toEqual(zeroCost);
	}
});
