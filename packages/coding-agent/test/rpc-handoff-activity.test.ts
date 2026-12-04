import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isSessionBusySnapshot, type SessionActivitySnapshot } from "../src/core/session-activity.ts";
import { isHandoffBusy } from "../src/modes/rpc/handoff-activity.ts";
import { DEFAULT_HANDOFF_GRACE_MS } from "../src/modes/rpc/host-lifecycle.ts";
import { opened } from "./suite/rpc-inprocess-host-metrics.ts";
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

// senpi#8057: the session handler answers `prompt` before its preflight runs, so the request itself has settled.
it("does not park while an acknowledged prompt is still in its preflight", async () => {
	const dir = await mkdtemp(join(tmpdir(), "handoff-prompt-"));
	const preflight = Promise.withResolvers<void>();
	const parked = Promise.withResolvers<void>();
	const prompts = new Set<Promise<void>>();
	try {
		await using rig = createInProcessRig(
			dir,
			{ onHandoffParked: async () => parked.resolve() },
			async (command) => {
				if (command.type !== "prompt") return;
				const call = preflight.promise;
				prompts.add(call);
				void call.finally(() => prompts.delete(call));
			},
			{ pendingPrompts: () => [...prompts] },
		);
		const session = opened(await rig.open("client", { cwd: dir, sessionPath: join(dir, "prompt.jsonl") }), 0);
		await rig.send("client", { type: "prompt", id: "p", sessionId: session.sessionId, message: "hi" });
		expect(rig.recordsFor("client")).toContainEqual(expect.objectContaining({ type: "queued", for_request: "p" }));
		await rig.router.beginDrain();
		await rig.settle();
		expect(rig.registry.peek(session.sessionId)?.state).toBe("open");
		expect(rig.records().some((record) => record.type === "session_closed")).toBe(false);
		preflight.resolve();
		await parked.promise;
		expect(rig.registry.peek(session.sessionId)).toBeUndefined();
	} finally {
		preflight.resolve();
		await rm(dir, { recursive: true, force: true });
	}
}, 10_000);
