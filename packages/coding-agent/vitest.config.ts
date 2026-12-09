import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../scripts/heavy-run-workers.mjs";
import { quarantineVitestAgentDir } from "../../scripts/vitest-agent-dir-quarantine.mjs";
import baseConfig, { workspaceSourcePaths } from "../../vitest.base.ts";

const aiSrcProviderScope = fileURLToPath(new URL("../ai/src/node/provider-scope.ts", import.meta.url));
const ptySrcIndex = fileURLToPath(new URL("../pty/src/index.ts", import.meta.url));

quarantineVitestAgentDir();

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			environment: "node",
			testTimeout: 30000,
			globalSetup: ["./test/helpers/source-compile-cache-global-setup.ts"],
			setupFiles: [
				fileURLToPath(new URL("../../scripts/vitest-temp-setup.ts", import.meta.url)),
				"./test/setup.ts",
			],
			// test/manual-qa/ holds real-surface QA drivers, not default-suite tests (test/AGENTS.md).
			// Run one explicitly with SENPI_MANUAL_QA=1 npx vitest run test/manual-qa/<file>.
			exclude: [...configDefaults.exclude, ...(process.env.SENPI_MANUAL_QA ? [] : ["test/manual-qa/**"])],
			// Tests run offline by default; opt in with allowNetwork() from test/test-network-env.ts.
			// Vitest runs on Node, so the Node.js runtime notice is off unless a test unstubs it.
			env: { PI_OFFLINE: "1", PI_SKIP_RUNTIME_NOTICE: "1" },
			unstubEnvs: true,
			reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
			silent: "passed-only",
			// Cap fork concurrency when CI is set. This suite's subprocess-lifecycle tests
			// (MCP keep-alive/ping-on-call fixtures, the default-on terminal PTY builtin,
			// and the Native RPC daemon listeners) each spawn several real child
			// processes. On the 4-vCPU GitHub runner, running these in parallel oversubscribes
			// CPU/IO and — worse in the release publish job — leaves child processes unreaped
			// long enough that the forks pool cannot exit, hanging the whole `npm test` step
			// (observed: coding-agent RUN never summarizes, orphan senpi/esbuild processes).
			// The same oversubscription flakes the local owner release, whose parallel forks
			// contend with the release build for CPU (daemon spawn timeouts, perf-bound
			// and race-control tests). A per-test timeout cannot fix a pool-shutdown hang.
			// Cap the forks pool to two workers whenever `CI` is set — GitHub Actions sets it,
			// and `scripts/release.mjs` sets it for its test gate so the local release
			// reproduces CI's run. Two workers keeps the subprocess-heavy suites isolated in
			// separate fork processes (no shared-event-loop contention, bounded CPU/IO on the
			// 4-vCPU runner) while halving the per-file re-import cost that dominated the
			// single-fork wall time (measured: 1364s at maxWorkers 1, ~60% import). One
			// worker was the deterministic-hang fix; two is the measured sweet spot between
			// that safety and suite wall time. Plain local `npm test` (no `CI`) keeps the
			// default pool for speed. A heavy-run budget (HEAVY_RUN_WORKERS) only lowers this bound.
			...(process.env.CI || process.env.GITHUB_ACTIONS
				? { pool: "forks" as const, maxWorkers: vitestMaxWorkers(2), teardownTimeout: 20000 }
				: { maxWorkers: vitestMaxWorkers() }),
			server: {
				deps: {
					external: [/@silvia-odwyer\/photon-node/],
				},
			},
		},
		resolve: {
			alias: [
				{ find: /^@code-yeongyu\/senpi$/, replacement: workspaceSourcePaths.codingAgentIndex },
				{ find: /^@earendil-works\/pi-ai\/node\/provider-scope$/, replacement: aiSrcProviderScope },
				{ find: /^@earendil-works\/pi-ai$/, replacement: workspaceSourcePaths.aiIndex },
				{ find: /^@earendil-works\/pi-agent-core$/, replacement: workspaceSourcePaths.agentIndex },
				{ find: /^@earendil-works\/pi-pty$/, replacement: ptySrcIndex },
				{
					find: /^@earendil-works\/pi-client$/,
					replacement: fileURLToPath(new URL("../client/src/index.ts", import.meta.url)),
				},
				{
					find: /^@earendil-works\/pi-protocol$/,
					replacement: fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
				},
				{ find: /^@mariozechner\/pi-ai$/, replacement: workspaceSourcePaths.aiIndex },
				{ find: /^@mariozechner\/pi-ai\/oauth$/, replacement: workspaceSourcePaths.aiOAuth },
				{ find: /^@mariozechner\/pi-agent-core$/, replacement: workspaceSourcePaths.agentIndex },
				{ find: /^@mariozechner\/pi-tui$/, replacement: workspaceSourcePaths.tuiIndex },
			],
		},
	}),
);
