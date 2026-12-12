#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const { jobs } = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const combined = jobs["macos-combined"];
// The steps whose macOS copies this job runs, where the other platforms still run the same commands: the terminal and
// Inspector parts of the Windows combined jobs, and the WebView matrix. The RPC supervisor exit regressions and the
// process-mode kernel suite have no such copy: on Linux the coding-agent shards and codemode-tests run them
// (senpi#7700), so this job owns those commands.
const windowsPart = (job, ids) => jobs[job].steps.filter((step) => ids.includes(step.id));
const originals = {
	"windows-combined terminal": windowsPart("windows-combined", ["terminal_pty", "terminal_extension", "agent_dir_guard"]),
	"windows-combined-build inspector": windowsPart("windows-combined-build", ["inspector"]),
	"webview-kernel": jobs["webview-kernel"].steps,
};
const suites = combined?.steps.filter((step) => step.id && /run-tests\.mjs|npm run test/.test(step.run ?? ""));

/** Every suite step runs after earlier failures but not after a failed install or snapshot or a cancellation. */
function assertSuiteConditions(steps) {
	for (const step of steps) {
		// Only the explicit success predicates in these real Actions expressions are supported.
		// An implicit success() or previous-suite dependency would skip work after a failure.
		const match = /^\$\{\{ !cancelled\(\) && steps\.install\.outcome == 'success' && steps\.(\w+)\.outcome == 'success' \}\}$/.exec(step.if);
		assert.ok(match, step.name);
		for (const [cancelled, install, snapshot, expected] of [
			[false, "success", "success", true],
			[false, "failure", "success", false],
			[false, "success", "failure", false],
			[true, "success", "success", false],
		]) {
			const condition = step.if.slice(3, -2)
				.replace("cancelled()", String(cancelled))
				.replace("steps.install.outcome", JSON.stringify(install))
				.replace(`steps.${match[1]}.outcome`, JSON.stringify(snapshot));
			assert.equal(Function(`return (${condition});`)(), expected, step.name);
		}
	}
}

// Runner allocation and required-status wiring are CI configuration contracts (#3130).
test("CI allocates one macOS runner while retaining the other matrix legs", () => {
	assert.ok(combined);
	assert.equal(combined["runs-on"], "macos-latest");
	// Pull requests never run it; every push to main does (senpi#6834, senpi#7969, ci-platform-scope.test.mjs).
	assert.equal(combined.if, "needs.platform-scope.outputs.full == 'true'");
	assert.deepEqual(Object.keys(jobs).filter((name) =>
		JSON.stringify(jobs[name]["runs-on"]).includes("macos") ||
		jobs[name].strategy?.matrix.os?.includes("macos-latest")), ["macos-combined"]);
	// Linux always, Windows only for a full run (senpi#3957); never macOS.
	assert.match(jobs["webview-kernel"].strategy.matrix.os,
		/^\$\{\{ fromJSON\(.*'\["ubuntu-latest", "windows-latest"\]' \|\| '\["ubuntu-latest"\]'\) \}\}$/);
	// The Windows copies of the terminal and Inspector suites run only for a full run: their Linux suites run in
	// test-workspaces and the coding-agent shards (senpi#7700).
	for (const [name, steps] of Object.entries(originals)) assert.ok(steps.length > 0, name);
	assert.ok(jobs["check-and-test"].needs.includes("macos-combined"));
	assert.ok(jobs["check-and-test"].steps.some((step) => step.run?.includes("needs.macos-combined.result")));
	assert.equal(jobs["process-kernel"], undefined);
});

test("shared setup preserves the toolchain pins and installs and builds once", () => {
	for (const name of ["Checkout", "Setup Node.js", "Setup Bun"]) {
		assert.deepEqual(combined.steps.find((step) => step.name === name),
			jobs["webview-kernel"].steps.find((step) => step.name === name));
	}
	const install = combined.steps.find((step) => step.id === "install");
	assert.equal(install.run, "npm ci --ignore-scripts\nnpm run build\n");
	assert.equal(combined.steps.filter((step) => step.run?.includes("npm ci")).length, 1);
	assert.equal(combined.steps.filter((step) => step.run?.includes("npm run build")).length, 1);
	// A hung suite may hold the scarce macOS runner only for its own step cap; the job cap is the sum of
	// the suite step caps plus setup margin, so no single hang can stretch the job beyond that.
	assert.equal(combined["timeout-minutes"], suites.reduce((sum, step) => sum + step["timeout-minutes"], 10));
});

test("all original commands and execution guards remain with WebView last", () => {
	assert.deepEqual(suites.map((step) => step.id),
		["process", "rpc", "terminal_pty", "terminal_extension", "agent_dir_guard", "inspector", "webview", "webview_launch"]);
	// Keep the macOS suite budgets from #3939 until #7192; the Linux/Windows caps can change independently.
	// webview_launch: the senpi#4174 launch file alone, after the other WebView files (senpi#7984).
	const macosSuiteCaps = { process: 12, rpc: 15, terminal_pty: 15, terminal_extension: 15, agent_dir_guard: 5, inspector: 20, webview: 12, webview_launch: 5 };
	for (const steps of Object.values(originals)) {
		for (const step of steps.filter((candidate) =>
			/run-tests\.mjs|npm run test/.test(candidate.run ?? ""))) {
			const replacement = suites.find((candidate) => candidate.name === step.name);
			assert.ok(replacement, step.name);
			assert.equal(replacement.run, step.run, step.name);
			assert.equal(replacement["working-directory"], step["working-directory"], step.name);
			assert.deepEqual(replacement.env, step.env, step.name);
			assert.equal(replacement["timeout-minutes"], macosSuiteCaps[replacement.id], `${step.name} keeps its macOS cap`);
			assert.equal(replacement["continue-on-error"], undefined, step.name);
		}
		for (const step of steps.filter((candidate) =>
			/Require the .*executed|orphaned kernel|readiness log|exit-event compiler/.test(candidate.name))) {
			assert.ok(combined.steps.some((candidate) => candidate.name === step.name && candidate.run === step.run), step.name);
		}
	}
	// The process-mode kernel suite and its guards, owned here alone on macOS (senpi#7700).
	assert.ok(suites.find((step) => step.id === "process").run.includes("test/js-process-kernel.test.ts"));
	for (const name of ["Fail on any orphaned kernel child", "Require the process-mode suite to have executed"]) {
		assert.ok(combined.steps.some((step) => step.name === name), name);
	}
	// The RPC supervisor exit regressions and their compiler preflight, owned here alone (senpi#7700).
	const rpc = suites.find((step) => step.id === "rpc");
	for (const file of ["3044-rpc-owner-lifetime", "3045-owner-review", "3054-supervisor-child-exit",
		"3054-process-exit-compiler", "3054-legacy-drain-deadline"]) {
		assert.ok(rpc.run.includes(`test/suite/regressions/${file}.test.ts`), file);
	}
	assert.ok(combined.steps.some((step) => step.name === "Require the POSIX exit-event compiler" &&
		step.run.includes("command -v cc")));
	assert.equal(combined.steps.filter((step) => step.run?.includes("test-temp-guard.mjs snapshot")).length, 5);
	assert.equal(combined.steps.filter((step) => step.run?.includes("test-temp-guard.mjs check")).length, 5);
});

test("suite conditions survive earlier failures but refuse failed installs, snapshots and cancellation", () => {
	assertSuiteConditions(suites);
	const gate = jobs["check-and-test"].steps.find((step) => step.run?.includes("ci-platform-scope.mjs verify"));
	// A full run (every main push) accepts only success; a non-full PR run may also skip it.
	for (const [full, result, expected] of [
		["true", "success", 0], ["true", "failure", 1], ["true", "cancelled", 1], ["true", "skipped", 1],
		["false", "skipped", 0], ["false", "failure", 1],
	]) {
		const needs = Object.fromEntries(jobs["check-and-test"].needs.map((name) =>
			[name, { result: name === "macos-combined" ? result : "success" }]));
		const script = gate.run
			.replace(/\$\{\{\s*needs\.platform-scope\.outputs\.full\s*\}\}/, full)
			.replace(/\$\{\{\s*needs\.platform-scope\.outputs\.heavy\s*\}\}/, "true")
			.replace(/\$\{\{\s*needs\.prompt-eq-scope\.outputs\.cases\s*\}\}/, "");
		const run = spawnSync("bash", ["-c", script], {
			cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000,
			env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) },
		});
		assert.equal(run.status, expected, `${full} ${result}: ${run.stdout}${run.stderr}`);
	}
});

test("the WebView executed check runs only after both passing WebView suite steps", () => {
	const check = combined.steps.find((step) => step.name === "Require the WebView suites to have executed");
	assert.equal(check.if, "${{ !cancelled() && steps.webview.outcome == 'success' && steps.webview_launch.outcome == 'success' }}");
	// senpi#7984: the senpi#4174 launch file runs alone, after every other Chrome-launching WebView file.
	const ids = combined.steps.map((step) => step.id);
	assert.ok(ids.indexOf("webview_launch") > ids.indexOf("webview"));
	assert.ok(!suites.find((step) => step.id === "webview").run.includes("js-kernel-webview-launch.test.ts"));
	assert.ok(suites.find((step) => step.id === "webview_launch").run.includes("vitest run test/js-kernel-webview-launch.test.ts "));
});

// The Windows-only suites on two shared-setup runners (senpi#7700), the way macos-combined combines the macOS legs:
// one install (and one build), and per former job its own temp snapshot/check pair, so a failing suite never skips
// the later ones. The pinned commands are a platform-coverage contract: every Windows-only test file the former
// jobs ran still runs, from the same directory, under the same shell and env. Each cap is twice the step's slowest time
// over the last 10 completed main runs of its former job, in whole minutes, with a 2-minute floor.
const WINDOWS_PARTS = {
	"windows-combined": {
		"hooks-trust-storage-windows": { suites: [
			{ id: "hooks_trust", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/hooks-trust.test.ts test/suite/hooks-trust-storage-errors.test.ts test/suite/hooks-trust-storage-release-errors.test.ts test/suite/hooks-trust-storage-aba.test.ts" },
		] },
		"tui-mouse-windows": { suites: [
			{ id: "tui_main_screen_mouse", cap: 2, dir: "packages/tui", run: "node ../../scripts/run-tests.mjs node --test --import tsx --import ./test/setup-multiplexer-env.mjs test/tui-main-screen-mouse.test.ts" },
			{ id: "tui_ask_user_mouse", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/ask-user-widget-mouse.test.ts" },
		] },
		"claude-executable-windows": { suites: [
			{ id: "claude_node", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/anthropic-subscription-executable-path-lookup.test.ts test/anthropic-subscription-executable-windows.test.ts --reporter=default --reporter=json --outputFile=vitest-node.json" },
			{ id: "claude_bun", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "bun ../../scripts/run-tests.mjs vitest run test/anthropic-subscription-executable-windows.test.ts --reporter=default --reporter=json --outputFile=vitest-bun.json" },
			{ id: "claude_cli_auth", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/anthropic-subscription-claude-cli-auth-windows.test.ts --reporter=default --reporter=json --outputFile=vitest-cli-auth.json\nnode -e '\n  const r = JSON.parse(require(\"fs\").readFileSync(\"vitest-cli-auth.json\", \"utf8\"));\n  const file = r.testResults.find((t) => t.name.replace(/\\\\/g, \"/\").endsWith(\"anthropic-subscription-claude-cli-auth-windows.test.ts\"));\n  const passed = file ? file.assertionResults.filter((a) => a.status === \"passed\").length : 0;\n  console.log(\"claude cli BROWSER .cmd test passed=\" + passed);\n  if (passed === 0) process.exit(1);\n'\n" },
		] },
		"bash-grandchild-console-windows": { suites: [
			{ id: "bash_console", cap: 2, dir: "packages/coding-agent", shell: "bash", env: {SENPI_CONSOLE_PROBE_RESULTS: "console-probe-results.jsonl"}, run: "node ../../scripts/run-tests.mjs vitest run test/bash-grandchild-console-windows.test.ts --reporter=verbose --reporter=json --outputFile=vitest-console.json" },
		] },
		// senpi#2628: the read-only attribute path of tool-image storage and session delete.
		"tool-media-windows": { suites: [
			{ id: "tool_media", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/rpc-tool-media-store.test.ts test/session-selector-delete-media.test.ts --reporter=default --reporter=json --outputFile=vitest-tool-media.json\nnode -e '\n  const r = JSON.parse(require(\"fs\").readFileSync(\"vitest-tool-media.json\", \"utf8\"));\n  for (const name of [\"rpc-tool-media-store.test.ts\", \"session-selector-delete-media.test.ts\"]) {\n    const file = r.testResults.find((t) => t.name.replace(/\\\\/g, \"/\").endsWith(\"/\" + name));\n    const passed = file ? file.assertionResults.filter((a) => a.status === \"passed\").length : 0;\n    console.log(name + \" passed=\" + passed);\n    if (passed === 0) process.exit(1);\n  }\n'\n" },
		] },
		"terminal-cross-os": { suites: [
			{ id: "terminal_pty", cap: 2, run: "npm run test --workspace @earendil-works/pi-pty" },
			{ id: "terminal_extension", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/suite/terminal-extension.test.ts test/suite/terminal-settings-notify.test.ts test/suite/shell-config-kind.test.ts test/suite/regressions/issue-1229-win-fswatch-noncanonical-abort.test.ts" },
			// senpi#8526: the guard's case-variant and directory-link cases need a case-insensitive file system.
			{ id: "agent_dir_guard", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/suite/regressions/6246-project-settings-real-home.test.ts test/suite/regressions/4753-agent-directory-command.test.ts" },
		] },
	},
	"windows-combined-build": {
		"tool-child-windows": { suites: [
			{ id: "tool_child", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs bun --bun ../../node_modules/vitest/vitest.mjs run src/modes/rpc/tool-child/windows-job.win32.test.ts src/modes/rpc/tool-child/launch-barrier.win32.test.ts src/modes/rpc/tool-child/child-containment.test.ts src/modes/rpc/tool-child/windows-breakaway.test.ts src/modes/rpc/tool-child/windows-command-line.test.ts src/core/windows-power-throttling.test.ts src/core/windows-power-throttling.win32.test.ts --reporter=verbose --reporter=json --outputFile=vitest-tool-child-win32.json" },
		] },
		"schedule-windows": { suites: [
			{ id: "schedule", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/schedule-runner.test.ts test/suite/schedule-extension.test.ts test/suite/schedule-cli.test.ts" },
		] },
		"compiled-extensions-windows": { suites: [
			{ id: "compiled_importer", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/extensions/bun-extension-importer.test.ts test/extensions/bun-extension-regressions.test.ts" },
			{ id: "compiled_relocated", cap: 2, shell: "bash", run: "node scripts/run-tests.mjs bun test scripts/compiled-extension-platform.test.ts scripts/compiled-extension-load.test.ts" },
		] },
		"inspector-handoff": { suites: [
			{ id: "inspector", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/regressions/inspector-endpoint-handoff.test.ts" },
		] },
		"rpc-windows": { suites: [
			{ id: "rpc_ensure", cap: 3, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/rpc-host-ensure.test.ts --reporter=verbose" },
			{ id: "rpc_private_fds", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/host-private-fds-pair.test.ts test/suite/host-private-fds-pair-inherit.test.ts test/suite/host-private-fds-proof-gate.test.ts test/suite/host-private-fd-inherit.test.ts --reporter=verbose" },
			{ id: "rpc_lifecycle", cap: 4, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/rpc-host-lifecycle.test.ts --reporter=verbose" },
			{ id: "rpc_socket_transport", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/rpc-socket-transport.test.ts --reporter=verbose --reporter=json --outputFile=vitest-socket-transport.json" },
			{ id: "rpc_host_cli", cap: 3, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/host-cli-win32.test.ts --reporter=verbose" },
			{ id: "rpc_process_identity", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/process-identity.test.ts --reporter=verbose" },
			{ id: "rpc_endpoint_registry", cap: 2, dir: "packages/coding-agent", run: "node ../../scripts/run-tests.mjs vitest run test/suite/rpc-endpoint-registry.test.ts --reporter=verbose" },
			{ id: "rpc_tui_control", cap: 2, dir: "packages/coding-agent", shell: "bash", run: "node ../../scripts/run-tests.mjs vitest run test/suite/interactive-session-control-win32.test.ts src/modes/rpc/tui-socket.observer.test.ts src/modes/interactive/attach.test.ts --reporter=verbose --reporter=json --outputFile=vitest-tui-control-win32.json" },
		] },
	},
};
const windowsSuites = (job) => jobs[job].steps.filter((step) => step.id && /run-tests\.mjs|npm run test/.test(step.run ?? ""));
const FULL_IF = "needs.platform-scope.outputs.full == 'true'";

test("CI runs the Windows-only suites on two shared-setup runners and gates on both", () => {
	for (const name of Object.keys(WINDOWS_PARTS)) {
		assert.equal(jobs[name]["runs-on"], "windows-latest", name);
		assert.equal(jobs[name].if, FULL_IF, name);
		assert.equal(jobs[name].needs, "platform-scope", name);
		assert.ok(jobs["check-and-test"].needs.includes(name), name);
		assert.ok(jobs["check-and-test"].steps.some((step) => step.run?.includes(`needs.${name}.result`)), name);
	}
	assert.equal(jobs["windows-combined"].name, "Windows combined");
	assert.equal(jobs["windows-combined-build"].name, "Windows combined (build)");
	for (const former of Object.values(WINDOWS_PARTS).flatMap(Object.keys)) assert.equal(jobs[former], undefined, former);
	// Their setup differs (Rust only; setup-python with a frozen bun install), so they keep their own runners.
	for (const name of ["socket-secret-native-windows", "python-kernel-windows"]) assert.equal(jobs[name]["runs-on"], "windows-latest", name);
});

test("each Windows runner installs once, builds only in the build job, and caps the job at its suites plus setup", () => {
	for (const [name, run] of [["windows-combined", "npm ci --ignore-scripts"], ["windows-combined-build", "npm ci --ignore-scripts\nnpm run build\n"]]) {
		const { steps } = jobs[name];
		for (const setup of ["Checkout", "Setup Node.js", "Setup Bun"]) {
			assert.deepEqual(steps.find((step) => step.name === setup), jobs["webview-kernel"].steps.find((step) => step.name === setup), `${name} ${setup}`);
		}
		assert.equal(steps.find((step) => step.id === "install").run, run, name);
		assert.equal(steps.filter((step) => step.run?.includes("npm ci")).length, 1, name);
		assert.equal(steps.filter((step) => step.run?.includes("npm run build")).length, run.includes("build") ? 1 : 0, name);
		assert.equal(jobs[name]["timeout-minutes"], windowsSuites(name).reduce((sum, step) => sum + step["timeout-minutes"], 10), name);
	}
});

test("every former Windows suite keeps its command, directory, shell, env, cap and temp owner", () => {
	for (const [name, parts] of Object.entries(WINDOWS_PARTS)) {
		const steps = jobs[name].steps;
		const expected = Object.values(parts).flatMap((part) => part.suites);
		// RPC runs last in the build job: it is the longest part.
		assert.deepEqual(windowsSuites(name).map((step) => step.id), expected.map((suite) => suite.id), name);
		for (const [former, { suites: partSuites }] of Object.entries(parts)) {
			const snapshotIds = new Set();
			for (const suite of partSuites) {
				const step = steps.find((candidate) => candidate.id === suite.id);
				assert.equal(step.run, suite.run, suite.id);
				assert.equal(step["working-directory"], suite.dir, suite.id);
				assert.equal(step.shell, suite.shell, suite.id);
				assert.deepEqual(step.env, suite.env, suite.id);
				assert.equal(step["timeout-minutes"], suite.cap, suite.id);
				// 2x the slowest step time over 10 main runs, never under the 2-minute floor.
				assert.ok(step["timeout-minutes"] >= 2, suite.id);
				snapshotIds.add(/steps\.(\w+_test_temp_snapshot)\.outcome/.exec(step.if)?.[1]);
			}
			// One temp owner per former job.
			assert.equal(snapshotIds.size, 1, former);
		}
		const snapshots = steps.filter((step) => step.run?.includes("test-temp-guard.mjs snapshot"));
		const checks = steps.filter((step) => step.run?.includes("test-temp-guard.mjs check"));
		assert.equal(snapshots.length, Object.keys(parts).length, name);
		assert.equal(checks.length, Object.keys(parts).length, name);
		assert.equal(new Set(snapshots.map((step) => step.id)).size, snapshots.length, name);
		assert.equal(new Set(snapshots.map((step) => step.run.split(" ")[3])).size, snapshots.length, name);
		assertSuiteConditions(windowsSuites(name));
	}
});

test("the Windows executed checks and summaries keep their base conditions", () => {
	const guards = {
		"windows-combined": {
			"Require the Windows shim test to have executed": "${{ !cancelled() && steps.claude_node.outcome == 'success' && steps.claude_bun.outcome == 'success' }}",
			"Require the console probe to have executed": "always() && steps.bash_console_test_temp_snapshot.outcome == 'success'",
		},
		"windows-combined-build": {
			"Require the real-kernel tests to have executed": "${{ !cancelled() && steps.tool_child.outcome == 'success' }}",
			"Summary": "always() && steps.tool_child_test_temp_snapshot.outcome == 'success'",
			"Summarize Inspector handoff": "always() && steps.inspector_test_temp_snapshot.outcome == 'success'",
			"Require the win32 gateway parity tests to have executed":
				"${{ !cancelled() && steps.rpc_socket_transport.outcome == 'success' && steps.rpc_tui_control.outcome == 'success' }}",
		},
	};
	for (const [name, expected] of Object.entries(guards)) {
		for (const [guard, condition] of Object.entries(expected)) {
			const matches = jobs[name].steps.filter((step) => step.name === guard);
			assert.equal(matches.length, 1, guard);
			assert.equal(matches[0].if, condition, guard);
		}
	}
});
