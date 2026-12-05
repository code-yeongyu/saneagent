import { describe, expect, it } from "vitest";
import { getBuiltinModels } from "../src/providers/all.ts";
import { catalogModel } from "./catalog-models.ts";

// The generator enables Anthropic-style cache_control only for these OpenRouter id prefixes; a
// leading "~" (OpenRouter's "-latest" aliases) is ignored when matching.
const CACHE_CONTROL_PREFIXES = ["anthropic/", "qwen/", "google/"] as const;

const allowlisted = (id: string) =>
	CACHE_CONTROL_PREFIXES.some((prefix) => (id.startsWith("~") ? id.slice(1) : id).startsWith(prefix));

describe("OpenRouter cache control metadata", () => {
	it.each(CACHE_CONTROL_PREFIXES)("enables cache control for a %s model", (prefix) => {
		const model = catalogModel("openrouter", "openai-completions", (m) => m.id.startsWith(prefix), `id ${prefix}*`);
		expect(model.compat?.cacheControlFormat).toBe("anthropic");
	});

	it("enables cache control for a ~anthropic/ latest alias", () => {
		const model = catalogModel(
			"openrouter",
			"openai-completions",
			(m) => m.id.startsWith("~anthropic/"),
			"id ~anthropic/*",
		);
		expect(model.compat?.cacheControlFormat).toBe("anthropic");
	});

	it("does not enable cache control outside the prefix allowlist", () => {
		const model = catalogModel("openrouter", "openai-completions", (m) => !allowlisted(m.id), "non-allowlisted id");
		expect(model.compat?.cacheControlFormat).toBeUndefined();
	});

	it("applies the prefix allowlist to every OpenRouter completions model", () => {
		const mismatched = getBuiltinModels("openrouter")
			.filter((model) => model.api === "openai-completions")
			.filter((model) => {
				const format = (model.compat as { cacheControlFormat?: string } | undefined)?.cacheControlFormat;
				return (format === "anthropic") !== allowlisted(model.id);
			})
			.map((model) => model.id);
		expect(mismatched).toEqual([]);
	});
});
