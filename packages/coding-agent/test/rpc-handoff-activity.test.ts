import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isSessionBusySnapshot, type SessionActivitySnapshot } from "../src/core/session-activity.ts";
import { isHandoffBusy } from "../src/modes/rpc/handoff-activity.ts";
import { DEFAULT_HANDOFF_GRACE_MS } from "../src/modes/rpc/host-lifecycle.ts";
import { assistantMessage, opened } from "./suite/rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./suite/rpc-inprocess-host-support.ts";

const idle: SessionActivitySnapshot = {
	isStreaming: false,
	isBashRunning: false,
	isCompacting: false,
	hasSessionWork: false,
	hasActiveWakeSource: false,
};

it("excludes only durable wake sources from handoff activity, not ordinary idle eviction", () => {
	expect(DEFAULT_HANDOFF_GRACE_MS).toBe(600_000);
	expect(isHandoffBusy(idle)).toBe(false);
	const monitor = { ...idle, hasActiveWakeSource: true };
	expect(isSessionBusySnapshot(monitor)).toBe(true);
	expect(isHandoffBusy(monitor)).toBe(false);
	for (const key of ["isStreaming", "isBashRunning", "isCompacting", "hasSessionWork"] as const) {
		expect(isHandoffBusy({ ...monitor, [key]: true })).toBe(true);
	}
});

it("does not park while an accepted host request is still in flight", async () => {
	const dir = await mkdtemp(join(tmpdir(), "handoff-request-"));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const parked = Promise.withResolvers<void>();
	try {
		await using rig = createInProcessRig(dir, { onHandoffParked: async () => parked.resolve() }, async () => {
			entered.resolve();
			await release.promise;
		});
		const session = opened(await rig.open("client", { cwd: dir, sessionPath: join(dir, "request.jsonl") }), 0);
		const request = rig.router.handle({ type: "get_state", sessionId: session.sessionId });
		await entered.promise;
		await rig.router.beginDrain();
		expect(rig.registry.peek(session.sessionId)?.state).toBe("open");
		expect(rig.records().some((record) => record.type === "session_closed")).toBe(false);
		release.resolve();
		await request;
		await parked.promise;
		expect(rig.registry.peek(session.sessionId)).toBeUndefined();
	} finally {
		release.resolve();
		await rm(dir, { recursive: true, force: true });
	}
}, 10_000);

// senpi#8057, senpi#8061: the session handler answers `prompt` before its preflight runs, so the request itself has
// settled. The fake binding then does what the real one does once the preflight ends: the turn writes the user message
// to the session's file and the prompt's answer goes to its client. Both must survive a drain that began meanwhile.
it("hands an acknowledged prompt over with its answer and its message when the drain began in its preflight", async () => {
	const dir = await mkdtemp(join(tmpdir(), "handoff-prompt-"));
	const sessionPath = join(dir, "prompt.jsonl");
	const preflight = Promise.withResolvers<void>();
	const parked = Promise.withResolvers<void>();
	const prompts = new Set<Promise<void>>();
	try {
		await using rig = createInProcessRig(
			dir,
			{ onHandoffParked: async () => parked.resolve() },
			async (command) => {
				if (command.type !== "prompt") return;
				const call = preflight.promise.then(() => {
					// A runtime the drain already parked is gone: its preflight has no session to start a turn in.
					const manager = rig.registry.peek(command.sessionId ?? "")?.runtime?.session.sessionManager;
					if (manager === undefined) return;
					manager.appendMessage({ role: "user", content: command.message, timestamp: Date.now() });
					manager.appendMessage(assistantMessage("turn result"));
					rig.writer.enqueue(command.sessionId ?? "", {
						type: "response",
						id: command.id,
						command: "prompt",
						success: true,
						data: { disposition: "started" },
					});
				});
				prompts.add(call);
				void call.finally(() => prompts.delete(call));
			},
			{ pendingPrompts: () => [...prompts] },
		);
		const session = opened(await rig.open("client", { cwd: dir, sessionPath }), 0);
		await rig.send("client", { type: "prompt", id: "p", sessionId: session.sessionId, message: "hi" });
		expect(rig.recordsFor("client")).toContainEqual(expect.objectContaining({ type: "queued", for_request: "p" }));
		await rig.router.beginDrain();
		await rig.settle();
		preflight.resolve();
		await parked.promise;
		await rig.settle();

		expect(rig.recordsFor("client")).toContainEqual(
			expect.objectContaining({ type: "response", id: "p", success: true }),
		);
		expect(rig.recordsFor("client")).toContainEqual(
			expect.objectContaining({ type: "session_closed", reason: "handoff_parked", sessionPath }),
		);
		const userTexts = (await readFile(sessionPath, "utf8"))
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { type: string; message?: { role: string; content: unknown } })
			.flatMap((entry) =>
				entry.type === "message" && entry.message?.role === "user" ? [entry.message.content] : [],
			);
		expect(userTexts).toEqual(["hi"]);
	} finally {
		preflight.resolve();
		await rm(dir, { recursive: true, force: true });
	}
});
