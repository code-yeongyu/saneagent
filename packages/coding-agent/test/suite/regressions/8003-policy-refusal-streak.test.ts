import { describe, expect, it } from "vitest";
import { PolicyRefusalStreak } from "../../../src/core/policy-refusal-streak.ts";

const refused = (model: string, input: string, at = "2026-12-02T00:00:00.000Z") => ({ model, input, at });

describe("senpi#8003 policy refusal streak", () => {
	it("reports the first refusal as input-scoped and the second, for another input, as context-scoped", () => {
		const streak = new PolicyRefusalStreak();
		expect(streak.refused(refused("a/m", "one", "t1"))).toBe("input");
		expect(streak.blocked).toBeUndefined();
		expect(streak.refused(refused("a/m", "two", "t2"))).toBe("context");
		expect(streak.blocked).toEqual({ model: "a/m", refusals: 2, since: "t1" });
	});

	it("does not count the same input refused twice", () => {
		const streak = new PolicyRefusalStreak();
		streak.refused(refused("a/m", "one"));
		expect(streak.refused(refused("a/m", "one"))).toBe("input");
		expect(streak.blocked).toBeUndefined();
	});

	it("starts over on another model", () => {
		const streak = new PolicyRefusalStreak();
		streak.refused(refused("a/m", "one"));
		expect(streak.refused(refused("b/m", "two", "t3"))).toBe("input");
		expect(streak.blocked).toBeUndefined();
	});

	it("is cleared by an answered turn, a model change or a fresh session", () => {
		const streak = new PolicyRefusalStreak();
		streak.refused(refused("a/m", "one"));
		streak.refused(refused("a/m", "two"));
		streak.reset();
		expect(streak.blocked).toBeUndefined();
		expect(streak.refused(refused("a/m", "three"))).toBe("input");
	});
});
