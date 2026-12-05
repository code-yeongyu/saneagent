import { afterEach, describe, expect, it } from "vitest";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import { whenRestoreDecided } from "../../../src/core/extensions/builtin/terminal/restore-session.ts";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { RpcSessionEntry } from "../../../src/modes/rpc/session-registry-types.ts";
import { type SessionUnloadPort, unloadSession } from "../../../src/modes/rpc/session-unload.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#3872: a host unloads sessions, so a session whose only live work is persistent monitors unloads; the teardown
// persists them and the reopen re-arms them. Work that a reopen does not bring back still refuses the unload.

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0).reverse()) {
		await harness.session.executeTool("kill_bash", { all: true }).catch(() => undefined);
		harness.cleanup();
	}
});

async function open(sibling?: Harness): Promise<Harness> {
	const file = sibling?.sessionManager.getSessionFile();
	const harness = await createHarness({
		persistSession: true,
		extensionFactories: [{ factory: registerTerminalExtension, path: "<builtin:terminal>" }],
		...(sibling === undefined || file === undefined
			? {}
			: { siblingOf: sibling, sessionManager: SessionManager.open(file), cwd: sibling.tempDir }),
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	await whenRestoreDecided(harness.sessionManager.getSessionId());
	return harness;
}

/** The host's unload port over one loaded session; its teardown is the host's close: `session_shutdown`, then dispose. */
function hostPort(harness: Harness): SessionUnloadPort {
	const entry = {
		state: "open",
		runtime: { session: harness.session },
		sessionPath: harness.sessionManager.getSessionFile(),
	} as unknown as RpcSessionEntry;
	return {
		draining: () => false,
		by: { connectionId: "test-client" },
		lookup: () => entry,
		code: String,
		otherRequests: () => 0,
		otherRequestsSettled: async () => {},
		pendingPrompts: () => [],
		otherAttachments: () => 0,
		openChildSessions: () => [],
		tearDown: async () => {
			await emitSessionShutdownEvent(harness.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			harness.session.dispose();
			await harness.session.whenToolChildClosed();
			return true;
		},
	};
}

async function unload(harness: Harness) {
	const response = await unloadSession(hostPort(harness), { type: "unload_session", sessionId: "loaded" });
	return response.command === "unload_session" && response.success ? response.data : undefined;
}

describe("senpi#3872: unload_session with persistent monitors", () => {
	it("unloads a session whose only live work is a persistent monitor, and the reopen re-arms it", async () => {
		const first = await open();
		const watch = await first.session.executeTool("monitor", {
			description: "release watch",
			command: "while true; do echo tick; sleep 30; done",
			persistent: true,
		});
		expect(watch.isError).toBeFalsy();

		expect(await unload(first)).toMatchObject({ outcome: "unloaded" });

		const second = await open(first);
		expect(second.session.activeWakeSources).toContain("terminal-monitors");
		const killed = await second.session.executeTool("kill_bash", { all: true });
		expect(killed.content).toEqual([{ type: "text", text: "Killed 1 session(s)." }]);
	});

	it("still refuses a non-persistent monitor, which a reopen would not bring back", async () => {
		const first = await open();
		const watch = await first.session.executeTool("monitor", {
			description: "deploy wait",
			command: "sleep 120",
			timeout_ms: 600_000,
		});
		expect(watch.isError).toBeFalsy();

		expect(await unload(first)).toMatchObject({
			outcome: "refused",
			reason: "extension_work",
			detail: "work published by terminal-monitors",
		});
	});
});
