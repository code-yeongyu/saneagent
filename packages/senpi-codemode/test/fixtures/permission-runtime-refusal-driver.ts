import { refusalOutcome, sandboxOutcome } from "./permission-runtime-refusal.ts";

// Run under Bun by test/js-kernel-permission-runtime-refusal.test.ts.
const report = {
	worker: await refusalOutcome("worker"),
	inline: await refusalOutcome("inline"),
	process: await refusalOutcome("process"),
	sandbox: { worker: await sandboxOutcome("worker"), process: await sandboxOutcome("process") },
};
process.stdout.write(`${JSON.stringify(report)}\n`);
