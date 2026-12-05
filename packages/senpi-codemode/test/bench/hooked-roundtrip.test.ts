import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { latencyScenarios } from "../../scripts/bench-scenarios-latency.ts";
import { createBenchSession, loadTarget } from "../../scripts/bench-session.ts";

it("witnesses each nested read in the target session's pre- and post-tool hooks", async () => {
	const scenario = latencyScenarios.find((entry) => entry.name === "hooked-roundtrip");
	if (!scenario) throw new Error("hooked-roundtrip is not a measured scenario");
	const modules = await loadTarget(fileURLToPath(new URL("../..", import.meta.url)));
	const fresh = () => createBenchSession(modules, "js");
	const session = await fresh();
	try {
		const result = await scenario.run({ session, fresh, language: "js", rep: 0 });
		expect(result.observations).toMatchObject({ bridgeCalls: 1, preToolCalls: 1, postToolCalls: 1 });
		expect(result.observations?.bytesPerRead).toBeGreaterThanOrEqual(1024);
	} finally {
		await session.dispose();
	}
}, 60_000);
