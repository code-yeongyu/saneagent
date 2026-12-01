// senpi#7980: these warnings are what `expose/session.ts` writes to the server log on every
// registration pass; a server with no catalog yet has nothing to filter and logs none.

import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { computeMcpExposurePolicy } from "../../src/core/extensions/builtin/mcp/expose/policy.ts";

function catalog(server: string, tools: readonly string[]) {
	return tools.map((tool) => ({ description: tool, schema: {}, server, tool }));
}

describe("exposure policy filter warning (senpi#7980)", () => {
	it.each([
		{ name: "no filters", config: {} },
		{ name: "includeTools", config: { includeTools: ["missing_*"] } },
		{ name: "excludeTools", config: { excludeTools: ["*"] } },
	])("an empty catalog logs no filter warning ($name)", ({ config }) => {
		const policy = computeMcpExposurePolicy([], config as never, defaultSettings as never);

		expect(policy.warnings).toEqual([]);
		expect(policy.registeredEntries).toEqual([]);
	});

	it("filters that empty a non-empty catalog give one warning naming the server", () => {
		const policy = computeMcpExposurePolicy(
			catalog("remote", ["tool_1", "tool_2"]) as never,
			{ includeTools: ["missing_*"] } as never,
			defaultSettings as never,
		);

		expect(policy.warnings).toEqual([
			"MCP server remote has 0 exposed tools after includeTools/excludeTools filters.",
		]);
	});
});
