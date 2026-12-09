#!/usr/bin/env node

// Error-only ACP peer for the acp-tool-qa negative control (senpi PR #7954, gate
// blocker C19). Speaks ACP v1 over stdio JSON-RPC: initialize and session/new
// succeed, then every session/prompt is answered with a JSON-RPC -32602 error
// whose message quotes the submitted prompt verbatim. No agent_message_chunk is
// ever emitted, so the acp tool's result text is exactly that error string —
// which contains the run nonce, while the tool result itself is an error. A QA
// oracle that only greps the tool text for the nonce would wrongly certify
// success; the CLI session record's isError bit is what must reject it.
// Spawned as a child process by acp-tool-qa.mjs; no CLI surface of its own.

let buffer = "";
process.stdin.setEncoding("utf8");
// Exit with the QA driver: a forgotten peer must not linger past its parent.
process.stdin.on("end", () => process.exit(0));

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const request = JSON.parse(line);
		if (request.method === undefined) continue; // client responses are not requests
		if (request.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: request.id,
				result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
			});
		} else if (request.method === "session/new") {
			send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "acp-error-peer-session-1" } });
		} else if (request.method === "session/prompt") {
			const text = (request.params.prompt ?? []).map((part) => part?.text ?? "").join(" ");
			send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: `Invalid prompt: ${text}` } });
		} else if (request.method === "session/close") {
			if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result: {} });
			process.exit(0);
		} else if (request.id !== undefined) {
			send({ jsonrpc: "2.0", id: request.id, result: {} });
		}
	}
});
