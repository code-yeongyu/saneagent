import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderWaitStatus } from "../src/modes/interactive/provider-wait-status.ts";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("ProviderWaitStatus (senpi#4608)", () => {
	it("counts the silence up once a second and hands the working line back when the wait clears", async () => {
		const lines: Array<string | undefined> = [];
		const status = new ProviderWaitStatus((text) => lines.push(text));
		status.update(Date.now() - 15_000);
		await vi.advanceTimersByTimeAsync(2_000);
		status.update(undefined);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(lines).toEqual([
			"waiting for provider · 15s silent",
			"waiting for provider · 16s silent",
			"waiting for provider · 17s silent",
			undefined,
		]);
	});

	it("stops counting when disposed", async () => {
		const lines: Array<string | undefined> = [];
		const status = new ProviderWaitStatus((text) => lines.push(text));
		status.update(Date.now());
		status.dispose();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(lines).toEqual(["waiting for provider · 0s silent"]);
	});
});
