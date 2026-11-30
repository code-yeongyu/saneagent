/**
 * senpi#7572 acceptance: the answer key is not present in the environment, files or descriptors of processes the
 * session's tools start, nor anywhere the engine writes. The real key goes through open, an attach that presents it, an
 * answer carrying it, a refused answer carrying it, error paths carrying it (a wrong session identity, an unknown
 * request, a progress frame, a malformed line, a keyed answer from an unattached connection) and close; meanwhile the
 * session's own `bash` call records its environment and its open descriptors. The host runs with
 * `SENPI_RPC_ALLOW_UNATTACHED=1`, its one mode that writes a log record per command, so the unattached answer is logged.
 * Then every line the in-process host wrote to stdout or stderr (those command records and any thrown error it
 * reports), every reply (error texts included), every byte under the scratch root (agent dir, session files, cwd, the
 * child's records) and the test process's environment are searched for the key. The host has no other log or trace
 * sink for commands.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASK_COMMAND, type DelegatedHost } from "../rpc-delegated-host-support.ts";
import { FrameLog, permissionHost } from "../rpc-delegated-permission-support.ts";
import type { WireRecord } from "../rpc-delegated-peer.ts";

let host: DelegatedHost | undefined;
afterEach(async () => {
	await host?.dispose();
	host = undefined;
}, 60_000);

/** Every regular file under `root`, read whole; a socket, a FIFO or a vanished entry is skipped. */
async function filesUnder(root: string): Promise<Array<{ path: string; bytes: Buffer }>> {
	const found: Array<{ path: string; bytes: Buffer }> = [];
	for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
		const path = join(entry.parentPath, entry.name);
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) continue;
		found.push({ path, bytes: await readFile(path) });
	}
	return found;
}

/** Records every chunk written to `stream` (console output included) while still writing it. */
function recordWrites(stream: NodeJS.WriteStream, into: string[]) {
	const original = stream.write;
	return vi.spyOn(stream, "write").mockImplementation((...args: unknown[]) => {
		const [chunk] = args;
		into.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
		return Reflect.apply(original, stream, args) as boolean;
	});
}

describe("#7572 the answer key never leaves the opener and the host's memory", () => {
	it("is absent from the host's log lines, replies and error texts, the tool child's environment and descriptors, and every file under the scratch root", async () => {
		const logged: string[] = [];
		const recorders = [recordWrites(process.stdout, logged), recordWrites(process.stderr, logged)];
		try {
			await keyStaysInMemory(logged);
		} finally {
			for (const recorder of recorders) recorder.mockRestore();
		}
	});
});

async function keyStaysInMemory(logged: readonly string[]): Promise<void> {
	vi.stubEnv("SENPI_RPC_ALLOW_UNATTACHED", "1");
	host = await permissionHost([], { hostArgs: ["--tools", "bash,read"] });
	const cwd = host.cwd;
	host.faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"bash",
					{
						command:
							"env > child-env.txt; ls -l /proc/self/fd > child-fds.txt; cat /proc/self/environ > child-environ.bin",
					},
					{ id: "dump" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);

	const opener = await host.proven();
	const log = new FrameLog(opener);
	const opened = await opener.send({ type: "open_session", designatedAnswerer: true });
	const data = opened.data as { sessionId: string; state: { sessionId: string }; answerKey: string };
	const key = data.answerKey;
	expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
	const { sessionId } = data;

	const holder = await host.proven();
	expect(
		await holder.send({
			type: "attach_session",
			sessionId,
			durableSessionId: data.state.sessionId,
			answerKey: key,
		}),
	).toMatchObject({ success: true, data: { answerer: true } });

	const dumped = log.next(
		(record) =>
			record.type === "tool_execution_end" && record.sessionId === sessionId && record.toolCallId === "dump",
	);
	const idle = log.next((record) => record.type === "agent_idle" && record.sessionId === sessionId);
	await opener.send({ type: "prompt", sessionId, message: "dump" });
	expect(await dumped).toMatchObject({ isError: false });
	await idle;

	const asked = log.next(
		(record) =>
			record.type === "extension_ui_request" && record.sessionId === sessionId && record.title === "Question",
	);
	void opener.send({ type: "prompt", sessionId, message: `/${ASK_COMMAND}` }).catch(() => {});
	const dialog = await asked;
	const keyed: WireRecord = {
		type: "extension_ui_response",
		sessionId,
		uiRequestId: dialog.id,
		value: "x",
		answerKey: key,
	};
	const answered = await opener.send(keyed);
	expect(answered).toMatchObject({ success: true });
	const refused = await opener.send(keyed);
	expect(refused.success).toBe(false);
	const errorReplies = [
		await holder.send({ type: "attach_session", sessionId, durableSessionId: "not-this-session", answerKey: key }),
		await opener.send({ ...keyed, uiRequestId: "no-such-request" }),
		await opener.send({ type: "extension_ui_progress", sessionId, id: "no-such-request", answerKey: key }),
		await (await host.proven()).send(keyed),
	];
	expect(errorReplies.map((reply) => reply.success)).toEqual([false, false, false, false]);
	opener.socket.write(`{"type":"extension_ui_response","sessionId":"${sessionId}","answerKey":"${key}",\n`);
	expect(await opener.send({ type: "get_protocol_info" })).toMatchObject({ success: true });
	expect(await opener.send({ type: "close_session", sessionId })).toMatchObject({ success: true });

	const replies = JSON.stringify([
		answered,
		refused,
		...errorReplies,
		...log.frames.filter((frame) => frame !== opened),
	]);
	expect(replies).not.toContain(key);
	expect(logged.filter((line) => line.includes(`extension_ui_response on ${sessionId}`))).toHaveLength(1);
	expect(logged.filter((line) => line.includes(key))).toEqual([]);
	const files = await filesUnder(host.scratch);
	expect(files.map((file) => file.path)).toEqual(
		expect.arrayContaining([join(cwd, "child-env.txt"), join(cwd, "child-fds.txt"), join(cwd, "child-environ.bin")]),
	);
	expect(files.filter((file) => file.bytes.includes(key)).map((file) => file.path)).toEqual([]);
	expect(Object.values(process.env).filter((value) => value?.includes(key))).toEqual([]);
	const descriptors = await readFile(join(cwd, "child-fds.txt"), "utf8");
	expect(descriptors).not.toContain(join(host.scratch, "s"));
}
