import { describe, expect, it } from "vitest";
import configReloadExtension from "../src/core/extensions/builtin/config-reload/index.ts";
import { builtinExtensions } from "../src/core/extensions/builtin/index.ts";

describe("#given the config-reload builtin is the first module a consumer loads", () => {
	it("#then the builtin list still carries its factory (no import cycle through the builtin index)", () => {
		const entry = builtinExtensions.find((extension) => extension.id === "config-reload");

		expect(entry?.factory).toBe(configReloadExtension);
		expect(typeof entry?.factory).toBe("function");
	});
});
