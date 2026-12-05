import { expect, it } from "vitest";
import { probeInProcess, sampleLatency } from "../../scripts/qa-inproc-latency.ts";

it("does not count a missing tool as the expected missing-file result", async () => {
	const tool = { read: async () => ({ text: "Tool read not found", hasError: true }) };
	await expect(probeInProcess("read-missing", tool, async () => ({}), "fixture")).rejects.toThrow(
		"Unexpected read-missing",
	);
});

it("drops twenty warm-ups and reports nearest-rank percentiles for two hundred real calls", async () => {
	let clock = 0;
	let calls = 0;
	const result = await sampleLatency(
		async () => {
			calls++;
			clock += calls <= 20 ? 10_000 : calls - 20;
		},
		() => clock,
	);
	expect(result).toEqual({ samples: 200, minMs: 1, p50Ms: 100, p95Ms: 190 });
	expect(calls).toBe(220);
});
