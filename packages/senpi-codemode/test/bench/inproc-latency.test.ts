import { expect, it } from "vitest";
import { sampleLatency } from "../../scripts/qa-inproc-latency.ts";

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
