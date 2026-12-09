import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../scripts/heavy-run-workers.mjs";

const telemetrySrcIndex = fileURLToPath(new URL("../telemetry/src/index.ts", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		testTimeout: 30000, // 30 seconds for API calls
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
		silent: "passed-only",
		setupFiles: [
			fileURLToPath(new URL("../../scripts/vitest-temp-setup.ts", import.meta.url)),
			...(process.env.CI || process.env.GITHUB_ACTIONS ? ["./test/ci-diagnostics.ts"] : []),
		],
		// The provider and Cursor lifecycle suites create real HTTP/HTTP2 clients and
		// child processes. Keep CI fork concurrency bounded so a small runner cannot
		// oversubscribe the process table and strand a worker during pool teardown.
		...(process.env.CI || process.env.GITHUB_ACTIONS
			? { pool: "forks" as const, maxWorkers: vitestMaxWorkers(2), teardownTimeout: 20000 }
			: { maxWorkers: vitestMaxWorkers() }),
	},
	resolve: {
		alias: [
			{ find: /^@earendil-works\/pi-telemetry$/, replacement: telemetrySrcIndex },
			{ find: /^@earendil-works\/pi-realm-registry$/, replacement: fileURLToPath(new URL("../realm-registry/src/index.ts", import.meta.url)) },
		],
	},
});
