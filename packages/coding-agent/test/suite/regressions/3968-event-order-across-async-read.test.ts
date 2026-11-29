import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type WireRecord, workerAcceptanceHost } from "./4272-worker-acceptance-support.ts";

// senpi#3968: session bodies are read from the session file asynchronously. A replacement still completes in the step
// that commits it: the client gets session_replaced and the command's answer before anything the new session's startup
// handlers emit, even while a body read (the effect ledger's reopen seal) is pending. Guards the RPC replacement order.
it("answers a fork before the new session's startup records reach the client", async () => {
	// given a worker session whose turn is persisted, so its bodies are read back from the file
	const host = await workerAcceptanceHost();
	try {
		const { sessionId } = await host.open();
		const settled = host.next("agent_settled", (record) => record.type === "agent_settled");
		expect((await host.request({ type: "prompt", sessionId, message: "question" })).success).toBe(true);
		await settled;
		const user = readFileSync(String(host.registry.peek(sessionId)?.sessionPath), "utf8")
			.trim()
			.split("\n")
			.map((line): { id?: string; type?: string; message?: { role?: string } } => JSON.parse(line))
			.find((entry) => entry.type === "message" && entry.message?.role === "user");
		if (!user?.id) throw new Error("the prompt persisted no user entry to fork from");
		const from = host.records.length;

		// when the client forks it
		const replaced = host.next("session_replaced", (record) => record.type === "session_replaced");
		const startup = host.next(
			"startup record",
			(record) =>
				record.type === "extension_ui_request" &&
				host.records.slice(from).some((seen) => seen.type === "session_replaced"),
		);
		const answer = await host.request({ type: "fork", sessionId, entryId: user.id });
		expect(answer.success, JSON.stringify(answer)).toBe(true);
		await replaced;
		await startup;

		// then the replacement and its answer precede every record the new session's startup emits
		const after: WireRecord[] = host.records.slice(from);
		const replacedAt = after.findIndex((record) => record.type === "session_replaced");
		const answeredAt = after.findIndex((record) => record.type === "response" && record.command === "fork");
		const startupAt = after.findIndex(
			(record, index) => index > replacedAt && record.type === "extension_ui_request",
		);
		expect(replacedAt, JSON.stringify(after.map((record) => record.type))).toBeGreaterThanOrEqual(0);
		expect(answeredAt).toBeGreaterThan(replacedAt);
		expect(startupAt).toBeGreaterThan(answeredAt);
	} finally {
		await host.dispose();
	}
}, 180_000);
