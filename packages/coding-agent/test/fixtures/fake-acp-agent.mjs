#!/usr/bin/env node

// A fake ACP agent for tests: speaks JSON-RPC over stdio exactly like the
// protocol module expects. Behavior is selected with FAKE_ACP_MODE:
//   happy      - answer everything, stream two message chunks and usage
//   permission - request permission before finishing; echo the outcome
//   hang       - initialize and create sessions, never answer prompts
//   garbage    - emit a non-JSON line before the happy flow
//   flood      - stream three 600k-char chunks to exercise the collection cap

import { writeFileSync } from "node:fs";

const SESSION_ID = "fake-acp-session-1";
const MODE = process.env.FAKE_ACP_MODE ?? "happy";
const PID_FILE = process.env.FAKE_ACP_PID_FILE;

if (PID_FILE !== undefined && PID_FILE !== "") {
	writeFileSync(PID_FILE, `${process.pid}\n${Object.keys(process.env).sort().join(",")}\n`);
}

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function update(sessionId, updateBody) {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: updateBody } });
}

function finishPrompt(request) {
	const sessionId = request.params.sessionId;
	if (MODE === "flood") {
		for (let i = 0; i < 3; i++) {
			update(sessionId, { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(600_000) } });
		}
	} else {
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { text: "FAKE-ACP-OK " } });
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { text: request.params.prompt[0].text } });
	}
	update(sessionId, {
		sessionUpdate: "usage_update",
		_meta: { promptTokens: 11, completionTokens: 4, totalTokens: 15 },
	});
	send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
}

function handleRequest(request) {
	if (request.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: request.id,
			result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
		});
		return;
	}
	if (request.method === "session/new") {
		send({ jsonrpc: "2.0", id: request.id, result: { sessionId: SESSION_ID } });
		return;
	}
	if (request.method === "session/prompt") {
		if (MODE === "hang") return;
		if (MODE === "permission") {
			const sessionId = request.params.sessionId;
			send({
				jsonrpc: "2.0",
				id: 900,
				method: "session/request_permission",
				params: {
					sessionId,
					options: [
						{ optionId: "allow-once", name: "Allow", kind: "allow_once" },
						{ optionId: "reject-once", name: "Deny", kind: "reject_once" },
					],
				},
			});
			pendingPermission = request;
			return;
		}
		finishPrompt(request);
		return;
	}
	if (request.method === "session/close") {
		if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result: {} });
		process.exit(0);
		return;
	}
	send({ jsonrpc: "2.0", id: request.id, result: {} });
}

let pendingPermission = undefined;

function handleClientResponse(response) {
	if (response.id === 900 && pendingPermission !== undefined) {
		const outcome = response.result?.outcome?.outcome ?? "none";
		const sessionId = pendingPermission.params.sessionId;
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { text: `PERM:${outcome}:` } });
		finishPrompt(pendingPermission);
		pendingPermission = undefined;
	}
}

if (MODE === "garbage") {
	process.stdout.write("this line is not json\n");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const message = JSON.parse(line);
		if (message.method !== undefined) handleRequest(message);
		else handleClientResponse(message);
	}
});
