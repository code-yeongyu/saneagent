/**
 * senpi#8533 across real generations: a prompt that reaches a session on the draining host after its last turn settled is
 * held there (journaled under its client id, no turn), the session parks, and the successor's reopen runs it exactly
 * once. A client re-sending the same id to the successor is answered by that admission and starts nothing.
 *
 * A user `bash` keeps the session from parking without an agent run, so the prompt lands in the settled-but-not-parked
 * state on every run: the bash touches a marker and blocks on a fifo the test opens once the prompt was answered.
 */
import { execFileSync } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HeldAnthropicModel, JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import { openedSessionId, type WireRecord } from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { OverlapLane } from "./8345-drain-overlap-support.ts";

const LATE = "[hold:late] late work";

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

function fileAppears(path: string, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const watcher = watch(join(path, ".."), () => {
			if (existsSync(path)) settle(resolve);
		});
		const timer = setTimeout(() => settle(() => reject(new Error(`${path} did not appear`))), timeoutMs);
		const settle = (finish: () => void): void => {
			clearTimeout(timer);
			watcher.close();
			finish();
		};
		if (existsSync(path)) settle(resolve);
	});
}

describe.skipIf(process.platform === "win32")("senpi#8533: input held by a draining host runs on the successor", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let sessionId: string;
	let sessionFile: string;
	let fifo: string;
	let bashDone: Promise<WireRecord>;

	beforeAll(async () => {
		({ host, held } = await lane.start("8533-held"));
		worker = await lane.connect(host);
		const opened = await worker.request({ id: "open", type: "open_session", cwd: host.qa.cwd });
		sessionId = openedSessionId(opened);
		sessionFile = ((opened.data as WireRecord).state as { sessionFile: string }).sessionFile;
		fifo = join(host.qa.root, "bash.fifo");
		const started = join(host.qa.root, "bash.started");
		execFileSync("mkfifo", [fifo]);
		bashDone = worker.request(
			{ id: "bash", type: "bash", sessionId, command: `touch '${started}'; cat '${fifo}' >/dev/null` },
			180_000,
		);
		await fileAppears(started, 30_000);
		const drainHeld = worker.waitFor(
			(record) => record.type === "session_paused" && record.sessionId === sessionId,
			120_000,
		);
		await lane.handOver(host);
		await drainHeld;
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("holds the prompt on the old host, parks the session, and runs the prompt once on the successor", async () => {
		const answer = await worker.request({
			id: "late",
			type: "prompt",
			sessionId,
			message: LATE,
			clientMessageId: "m-late",
		});
		expect(answer).toMatchObject({ success: true, data: { disposition: "queued" } });

		const parked = worker.waitFor((record) => record.type === "session_closed" && record.sessionId === sessionId);
		await writeFile(fifo, "go\n");
		await bashDone;
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: sessionFile });

		const fresh = await lane.connect(host);
		const reopened = openedSessionId(
			await fresh.request({ id: "reopen", type: "open_session", cwd: host.qa.cwd, sessionPath: sessionFile }),
		);
		const ended = fresh.waitFor((record) => record.type === "agent_end" && record.sessionId === reopened, 120_000);
		await held.arrived("late");
		held.release("late");
		await ended;

		const resent = await fresh.request({
			id: "resend",
			type: "prompt",
			sessionId: reopened,
			message: LATE,
			clientMessageId: "m-late",
		});
		expect(resent).toMatchObject({ success: true });
		const { messages } = dataOf(
			await fresh.request({ id: "messages", type: "get_messages", sessionId: reopened }),
		) as {
			messages: Array<{ role: string }>;
		};
		expect(
			messages.filter((message) => message.role === "user" && occurrences(JSON.stringify(message), "late work") > 0),
		).toHaveLength(1);
		expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
		expect(dataOf(await fresh.request({ id: "state", type: "get_state", sessionId: reopened }))).toMatchObject({
			isStreaming: false,
		});
	}, 240_000);
});
