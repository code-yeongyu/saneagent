import { describe, expect, it } from "vitest";
import { COMPUTER_TIPS } from "../../src/modes/interactive/tips/catalog/computer-tips.ts";
import { TIP_DEFINITIONS } from "../../src/modes/interactive/tips/registry.ts";

describe("computer tips", () => {
	it("registers every computer tip, shown only where the /computer command exists", () => {
		const computerTips = TIP_DEFINITIONS.filter((tip) => tip.id.startsWith("computer."));

		expect(computerTips.map((tip) => tip.id)).toEqual(COMPUTER_TIPS.map((tip) => tip.id));
		for (const tip of computerTips) {
			expect({ id: tip.id, requiresCommand: tip.requiresCommand }).toEqual({
				id: tip.id,
				requiresCommand: "computer",
			});
		}
	});
});
