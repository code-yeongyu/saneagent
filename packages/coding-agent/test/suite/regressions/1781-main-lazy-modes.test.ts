/**
 * senpi#1781 - command/mode-only module graphs must not be evaluated before `main()` runs.
 *
 * `dist/main.js` is imported by every launch, so every module statically reachable from it is
 * resolved, parsed, compiled and evaluated before the first argument is inspected - whether the run
 * is `senpi --help`, an interactive session or an RPC host. The modules pinned here belong to one
 * command or one mode: the RPC host cluster, the package
 * manager CLI, the `--list-tips` tip registry and the `--resume` session picker. They are now
 * `await import(...)`ed at the branch that uses them and must stay there.
 *
 * The probe is Node's own loader hook, not a source scan: a deferred import is absent by
 * construction, while a reintroduced top-level edge - direct or transitive, under any specifier -
 * reappears here. Two properties are asserted, because they fail differently:
 *
 * 1. `main.js` must not RESOLVE the deferred specifiers. This is the edge this lane owns, and it is
 *    exact: only `dist/main.js` can resolve `./modes/rpc/rpc-mode.js`, so the entry is proof that
 *    the static import came back.
 * 2. Deferred subgraphs and the retired app-server tree must be absent from the whole graph.
 */
import { describe, expect, it } from "vitest";
import { INTERNAL_SUPERVISOR_FLAG } from "../../../src/modes/rpc/host-lifecycle.ts";
import { INTERNAL_SUPERVISOR_ROUTE_FLAG } from "../../../src/modes/rpc/supervisor-route.ts";
import { probeImportGraph } from "../../helpers/esm-import-graph-probe.ts";
import { assertWorkspaceBuildPrerequisite } from "../../support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const repoRoot = new URL("../../../../..", import.meta.url).pathname;

// Probed while the file is collected: the assertions read the recorded graph, never the probe's duration (senpi#4880).
const startupGraph = await probeImportGraph(repoRoot, `${repoRoot}/packages/coding-agent/dist/main.js`);

/** Every specifier `dist/main.js` itself must no longer resolve, with the branch that owns it. */
const DEFERRED_SPECIFIERS = [
	{ specifier: "./package-manager-cli.js", branch: "install/remove/update/list/config (cli/deferred-commands.ts)" },
	{
		specifier: "./modes/rpc/host-lifecycle.js",
		branch: "--internal-rpc-host-supervisor (modes/rpc/supervisor-route.ts)",
	},
	{ specifier: "./modes/rpc/multi-session-host.js", branch: "--mode rpc --multi-session" },
	{ specifier: "./modes/rpc/rpc-mode.js", branch: "--mode rpc" },
	{ specifier: "./cli/list-tips.js", branch: "--list-tips" },
	{ specifier: "./cli/session-picker.js", branch: "--resume" },
] as const;

/** Subgraphs no other startup module reaches: once main defers them, nothing loads them. */
const FORBIDDEN_SUBGRAPHS = [
	{ pattern: /\/dist\/modes\/rpc\/multi-session-host\.js$/u, owner: "--mode rpc --multi-session" },
	{ pattern: /\/dist\/package-manager-cli\.js$/u, owner: "the package-manager commands" },
] as const;

const APP_SERVER_SUBGRAPH = /\/dist\/modes\/app-server\//u;

describe("main() lazy command and mode graphs", () => {
	it("keeps command/mode-only modules out of the dist/main.js static import graph", () => {
		// Guards the probe itself: a graph this small means the walk failed, not that the CLI got
		// lean, and every assertion below would pass vacuously.
		expect(startupGraph.entries.length).toBeGreaterThan(500);

		// Soft assertions: every pin below is independent, so one reintroduced import must not hide
		// the others from the failure report.
		for (const { specifier, branch } of DEFERRED_SPECIFIERS) {
			const resolved = startupGraph.entries.filter((entry) => entry.specifier === specifier);
			expect
				.soft(
					resolved.map((entry) => entry.url),
					`dist/main.js statically imports ${specifier}; it must be awaited at ${branch}`,
				)
				.toEqual([]);
		}

		for (const { pattern, owner } of FORBIDDEN_SUBGRAPHS) {
			const reached = startupGraph.entries.filter((entry) => pattern.test(entry.url)).map((entry) => entry.url);
			expect
				.soft(reached, `${pattern.source} is reachable from dist/main.js but is only used by ${owner}`)
				.toEqual([]);
		}

		const appServer = startupGraph.entries
			.filter((entry) => APP_SERVER_SUBGRAPH.test(entry.url))
			.map((entry) => entry.url);
		expect
			.soft(
				new Set(appServer).size,
				`the retired app-server tree is reachable from dist/main.js: ${[...new Set(appServer)].slice(0, 3).join(", ")}`,
			)
			.toBe(0);
	});

	it("scans for the same supervisor sentinel the host lifecycle defines", () => {
		// The route module copies the literal so the sentinel scan does not import the module it
		// defers; this is what keeps the copy honest.
		expect(INTERNAL_SUPERVISOR_ROUTE_FLAG).toBe(INTERNAL_SUPERVISOR_FLAG);
	});
});
