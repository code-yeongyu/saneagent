import { refusalOutcome } from "./permission-runtime-refusal.ts";

// Run under Bun by test/js-kernel-permission-runtime-refusal.test.ts.
const outcomes = {
	worker: await refusalOutcome("worker"),
	inline: await refusalOutcome("inline"),
	process: await refusalOutcome("process"),
};
process.stdout.write(`${JSON.stringify(outcomes)}\n`);
