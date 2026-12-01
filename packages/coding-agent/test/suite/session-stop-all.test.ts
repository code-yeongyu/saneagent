import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import { createGoal, readGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../src/core/extensions/builtin/goal/store-ref.ts";
import stopExtension from "../../src/core/extensions/builtin/stop/index.ts";
import {
	connectSessionLiveness,
	type SessionLiveness,
} from "../../src/core/extensions/builtin/session-liveness/connect.ts";
import sessionLivenessExtension from "../../src/core/extensions/builtin/session-liveness/index.ts";
import registerTerminalExtension from "../../src/core/extensions/builtin/terminal/index.ts";
import { whenRestoreDecided } from "../../src/core/extensions/builtin/terminal/restore-session.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { ExtensionAPI, ExtensionFactory, SessionStopReport } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

// oh-my-openagent#14390: one stop ends everything the session owns, and a restart brings none of it back.

/** Stands in for an extension that owns child work (omo's task component): it answers the stop with what it ended. */
function childOwner(stopped: string[]): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on("session_stop", () => {
			stopped.push("child-1");
			return { stopped: [{ kind: "child", id: "child-1", label: "fix the login flow" }], failed: [] };
		});
	};
}

/** The liveness fold the todo widget draws from (senpi#1146), captured as the widget connects to it. */
const liveness = new Map<string, SessionLiveness>();
const livenessProbe: ExtensionFactory = (pi) => {
	pi.on("session_start", (_event, ctx) => {
		const handle = connectSessionLiveness(pi.events);
		if (handle !== undefined) liveness.set(ctx.sessionManager.getSessionId(), handle);
	});
};

/** An owner whose work could not be stopped, loaded from a folder extension's `index.ts` entry file. */
const failingOwner = {
	factory: ((pi: ExtensionAPI) => {
		pi.on("session_stop", () => ({
			stopped: [],
			failed: [{ kind: "child", id: "c1", label: "nightly sync", reason: "task host unreachable" }],
		}));
	}) satisfies ExtensionFactory,
	path: "/extensions/flaky-owner/index.ts",
};

function extensions(stopped: string[]) {
	return [
		{ factory: sessionLivenessExtension, path: "<builtin:session-liveness>" },
		{ factory: livenessProbe, path: "<test:liveness-probe>" },
		{ factory: registerTerminalExtension, path: "<builtin:terminal>" },
		{ factory: goalExtension, path: "<builtin:goal>" },
		{ factory: stopExtension, path: "<builtin:stop>" },
		{ factory: childOwner(stopped), path: "<test:child-owner>" },
	];
}

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0).reverse()) {
		await harness.session.executeTool("kill_bash", { all: true }).catch(() => undefined);
		harness.cleanup();
	}
});

async function open(
	stopped: string[],
	sibling?: Harness,
	factories: readonly { factory: ExtensionFactory; path: string }[] = extensions(stopped),
): Promise<Harness> {
	const file = sibling?.sessionManager.getSessionFile();
	const harness = await createHarness({
		persistSession: true,
		extensionFactories: [...factories],
		...(sibling === undefined || file === undefined
			? {}
			: { siblingOf: sibling, sessionManager: SessionManager.open(file), cwd: sibling.tempDir }),
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	await whenRestoreDecided(harness.sessionManager.getSessionId());
	return harness;
}

/** Arm all four kinds of work a session owns: an active goal, a persistent monitor, a background shell, a child. */
async function armEverything(harness: Harness): Promise<void> {
	await createGoal(goalStoreRef(harness.sessionManager, harness.tempDir), "Ship the release, then stop");
	const monitor = await harness.session.executeTool("monitor", {
		description: "release watch",
		command: "while true; do echo tick; sleep 30; done",
		persistent: true,
	});
	expect(monitor.isError).toBeFalsy();
	const shell = await harness.session.executeTool("bash", {
		command: "sleep 300",
		run_in_background: true,
		description: "long build",
	});
	expect(shell.isError).toBeFalsy();
}

async function armReleaseWatch(harness: Harness): Promise<void> {
	const monitor = await harness.session.executeTool("monitor", {
		description: "release watch",
		command: "while true; do echo tick; sleep 30; done",
		persistent: true,
	});
	expect(monitor.isError).toBeFalsy();
}

/**
 * A regular file where the monitor state dirs live: removing `<state>/<monitor id>` then fails with ENOTDIR on POSIX, as
 * root too. win32 may report ENOENT instead, which `force: true` ignores, so the callers skip win32.
 */
function blockStateDirRemoval(harness: Harness): void {
	const stateRoot = join(harness.sessionManager.getSessionDir(), "extensions", "terminal", "state");
	rmSync(stateRoot, { recursive: true, force: true });
	writeFileSync(stateRoot, "");
}

/** The model obeys "then stop" inside a turn: it calls `stop_session` by name, and the report comes back as the result. */
async function modelStops(harness: Harness): Promise<SessionStopReport> {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("stop_session", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("Stopped."),
	]);
	await harness.session.prompt("Ship the release, then stop.");
	return stopResult(harness).details as SessionStopReport;
}

function stopResult(harness: Harness) {
	const end = harness.eventsOfType("tool_execution_end").findLast((event) => event.toolName === "stop_session");
	expect(end?.isError).toBe(false);
	return end?.result;
}

function stopText(harness: Harness): string {
	const content: readonly { type: string; text?: string }[] = stopResult(harness)?.content ?? [];
	return content.map((part) => part.text ?? "").join("");
}

async function restart(stopped: string[], harness: Harness): Promise<Harness> {
	await emitSessionShutdownEvent(harness.getExtensionRunner(), { type: "session_shutdown", reason: "quit" });
	harness.session.dispose();
	return open(stopped, harness);
}

/** What the reopened session still holds: the goal on disk and every terminal session it restored. */
async function heldAfterReopen(harness: Harness) {
	const goal = await readGoal(goalStoreRef(harness.sessionManager, harness.tempDir));
	const killed = await harness.session.executeTool("kill_bash", { all: true });
	const text = killed.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	return { goalStatus: goal?.status ?? null, restoredSessions: Number(/Killed (\d+)/.exec(text)?.[1] ?? "-1") };
}

describe("session stop (oh-my-openagent#14390)", () => {
	it("control: without a stop, a restart revives the goal and restores the persistent monitor", async () => {
		const stopped: string[] = [];
		const first = await open(stopped);
		await armEverything(first);
		const second = await restart(stopped, first);
		const held = await heldAfterReopen(second);
		expect(held.goalStatus).toBe("active");
		expect(held.restoredSessions).toBeGreaterThan(0);
	});

	it("stop_session ends the goal, every monitor and shell, and each owner's children; a restart brings none back", async () => {
		const stopped: string[] = [];
		const first = await open(stopped);
		await armEverything(first);

		const report = await modelStops(first);
		const kinds = (path: string) =>
			report.owners.find((owner) => owner.extensionPath === path)?.stopped.map((item) => item.kind) ?? [];
		expect(kinds("<builtin:goal>")).toEqual(["goal"]);
		expect(kinds("<builtin:terminal>").sort()).toEqual(["background_shell", "monitor"]);
		expect(kinds("<test:child-owner>")).toEqual(["child"]);
		expect(report.owners.flatMap((owner) => owner.failed)).toEqual([]);
		expect(stopped).toEqual(["child-1"]);

		const second = await restart(stopped, first);
		expect(await heldAfterReopen(second)).toEqual({ goalStatus: null, restoredSessions: 0 });
	});

	it("a person's /stop all typed mid-turn ends that turn before stopping, so the turn cannot arm work again", async () => {
		const first = await open([]);
		await createGoal(goalStoreRef(first.sessionManager, first.tempDir), "Ship the release, then stop");
		first.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 120" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("monitor", { description: "re-armed", command: "sleep 120" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done."),
		]);
		const toolRunning = new Promise<void>((resolve) => {
			const unsubscribe = first.session.subscribe((event) => {
				if (event.type !== "tool_execution_start" || event.toolName !== "bash") return;
				unsubscribe();
				resolve();
			});
		});
		const turn = first.session.prompt("Ship the release, then stop.");
		await toolRunning;

		await first.session.prompt("/stop all");
		await turn;

		expect(first.session.isStreaming).toBe(false);
		expect(first.getPendingResponseCount()).toBe(2);
		expect(await readGoal(goalStoreRef(first.sessionManager, first.tempDir))).toBeNull();
		const killed = await first.session.executeTool("kill_bash", { all: true });
		expect(killed.content).toEqual([{ type: "text", text: "Killed 0 session(s)." }]);
	});

	it("after a stop the todo widget's liveness reads not working: no bounded watch is left to keep it active", async () => {
		const first = await open([]);
		const watch = await first.session.executeTool("monitor", {
			description: "ci watch",
			command: "sleep 120",
			timeout_ms: 600_000,
		});
		expect(watch.isError).toBeFalsy();
		const fold = liveness.get(first.sessionManager.getSessionId());
		expect(fold?.working()).toBe(true);

		await modelStops(first);

		expect(fold?.working()).toBe(false);
	});

	it("does not report a shell that already exited as stopped", async () => {
		const first = await open([]);
		const done = await first.session.executeTool("bash", { command: "echo finished" });
		expect(done.isError).toBeFalsy();

		const report = await modelStops(first);

		expect(report.owners.flatMap((owner) => owner.stopped)).toEqual([
			{ kind: "child", id: "child-1", label: "fix the login flow" },
		]);
	});

	it("says it stopped nothing when the only answering owner failed, naming a folder extension by its folder", async () => {
		const withoutChildOwner = extensions([]).filter((entry) => entry.path !== "<test:child-owner>");
		const first = await open([], undefined, [...withoutChildOwner, failingOwner]);
		first.setResponses([
			fauxAssistantMessage([fauxToolCall("stop_session", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Stopped."),
		]);
		await first.session.prompt("Stop.");

		expect(stopText(first)).toBe(
			[
				"Stopped nothing.",
				"Could not stop 1 item(s):",
				'- flaky-owner: child "nightly sync": task host unreachable',
			].join("\n"),
		);
	});

	// POSIX only: the blocked removal relies on ENOTDIR, which `rm(..., { force: true })` does not raise on win32.
	it.skipIf(process.platform === "win32")(
		"reports a monitor whose state dir cannot be removed and still leaves nothing to restore",
		async () => {
			const stopped: string[] = [];
			const first = await open(stopped);
			await armReleaseWatch(first);
			blockStateDirRemoval(first);

			const report = await modelStops(first);

			const terminal = report.owners.find((owner) => owner.extensionPath === "<builtin:terminal>");
			expect(terminal?.stopped.map((item) => item.kind)).toEqual(["monitor"]);
			expect(terminal?.failed).toEqual([
				expect.objectContaining({
					kind: "monitor",
					label: "release watch",
					reason: expect.stringMatching(/^stopped, but its state dir could not be removed: ENOTDIR/),
				}),
			]);
			const second = await restart(stopped, first);
			expect(await heldAfterReopen(second)).toEqual({ goalStatus: null, restoredSessions: 0 });
		},
	);

	it.skipIf(process.platform === "win32")(
		"kill_bash all names a monitor whose state dir it could not remove",
		async () => {
			const first = await open([]);
			await armReleaseWatch(first);
			blockStateDirRemoval(first);

			const killed = await first.session.executeTool("kill_bash", { all: true });

			const text = killed.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			expect(text).toMatch(
				/^Killed 1 session\(s\)\.\n- mon_\S+: stopped, but its state dir could not be removed: ENOTDIR/,
			);
		},
	);

	it("is idempotent: a second stop with nothing armed reports nothing and fails nothing", async () => {
		const first = await open([]);
		await modelStops(first);
		const report = await modelStops(first);
		expect(
			report.owners
				.filter((owner) => owner.extensionPath !== "<test:child-owner>")
				.flatMap((owner) => owner.stopped),
		).toEqual([]);
		expect(report.owners.flatMap((owner) => owner.failed)).toEqual([]);
	});
});
