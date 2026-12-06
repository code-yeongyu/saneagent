#!/usr/bin/env node

// A fake ACP agent for tests: speaks JSON-RPC over stdio exactly like the
// protocol module expects. Behavior is selected with FAKE_ACP_MODE (or --mode):
//   happy       - answer everything, stream two message chunks and usage
//   permission  - request permission before finishing; echo the outcome
//   no-reject   - request permission offering only an allow option
//   hang        - initialize and create sessions, never answer prompts
//   no-init     - never answer initialize
//   die         - exit mid-turn on session/prompt
//   dead-stdin  - close stdin on session/prompt and never answer
//   future      - negotiate a protocol version the client must refuse
//   strict-init - accept only supported boolean config capability, no filesystem or terminal
//   garbage     - emit junk lines (non-JSON and non-object) before the happy flow
//   flood       - stream three 600k-char chunks to exercise the collection cap
//   stream      - a thought, a tool call that completes, then the reply chunks and usage
//   stream-hang - the same updates, then never answer the prompt
//   coalesced   - reply, response and a stray later update in ONE stdout write
//   long-stream - five 700-character message chunks, then settle
//   many-tools  - thirty settled tool calls, then a late failure for the first
//   scripted    - replies from a script file (FAKE_ACP_SCRIPT), one block per prompt,
//                 chosen by the prompt text; see scriptedReply
//   config      - answer each prompt with the session/set_config_option values applied so far
//   config-refuse - refuse every session/set_config_option with -32602, like an unknown model
//   auth-refuse - refuse session/new the way vibe does without a login
//   config-stall - never answer session/set_config_option
//   close-stall - never answer session/close
// FAKE_ACP_CLOSE_RECEIPT stalls session/close in any mode and records the child's PID there.
// The pid file (FAKE_ACP_PID_FILE or --pid-file) records the process pid plus
// the child environment's key names, so tests can assert on both.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, readFileSync, watch, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

const SESSION_ID = "fake-acp-session-1";

function argValue(flag) {
	const index = process.argv.indexOf(flag);
	return index === -1 ? undefined : process.argv[index + 1];
}

const MODE = process.env.FAKE_ACP_MODE ?? argValue("--mode") ?? "happy";
const PID_FILE = process.env.FAKE_ACP_PID_FILE ?? argValue("--pid-file");
const PERMISSION_LOG = process.env.FAKE_ACP_PERMISSION_LOG;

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
	settlePrompt(request);
}

function settlePrompt(request) {
	update(request.params.sessionId, {
		sessionUpdate: "usage_update",
		// Standard ACP v1 usage fields plus the _meta token-count vendor extension.
		used: 53,
		size: 200,
		_meta: { promptTokens: 11, completionTokens: 4, totalTokens: 15 },
	});
	send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
}

/** The `stream` and `stream-hang` turns: a thought, a tool call that runs to completion, then the reply. */
function streamTurn(request) {
	const sessionId = request.params.sessionId;
	update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "THINK-1 " } });
	update(sessionId, { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read notes.md", status: "pending" });
	update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress" });
	update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FAKE-ACP-OK " } });
	update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: request.params.prompt[0].text } });
	if (MODE === "stream") settlePrompt(request);
}

/**
 * The `coalesced` turn: the reply, the response and a stray later update, in ONE stdout write,
 * so the client handles all three lines from a single read of its input.
 */
function coalescedTurn(request) {
	const sessionId = request.params.sessionId;
	const chunk = (text) => ({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
	});
	const frames = [
		chunk("answer"),
		{ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } },
		chunk("outside-turn"),
	];
	process.stdout.write(
		frames
			.map((frame) => `${JSON.stringify(frame)}\n`)
			.join(""),
	);
}

/** The `long-stream` turn: five 700-character chunks, more than one live view can hold. */
function longStreamTurn(request) {
	for (const letter of "abcde") {
		update(request.params.sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: letter.repeat(700) },
		});
	}
	settlePrompt(request);
}

/** The `many-tools` turn: thirty tool calls that each settle, then the first one fails again. */
function manyToolsTurn(request) {
	const sessionId = request.params.sessionId;
	for (let call = 1; call <= 30; call++) {
		update(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: `tool-${call}`,
			title: `Read ${call}.md`,
			status: "pending",
		});
		update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: `tool-${call}`, status: "completed" });
	}
	// No title here on purpose: a view that still remembers this call would show it.
	update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "failed" });
	settlePrompt(request);
}

/**
 * A `scripted` reply. The script file holds blocks separated by `@reply` lines; a block opens
 * with `@when <text>` to apply only to a prompt containing that text, and the first matching
 * block in file order wins (the block without `@when` is the fallback). Inside a block:
 * `@thought <text>` streams a thought chunk, `@tool <id> <status> <title>` a tool call (first
 * sighting of the id) or its status update, `@stop <reason>` sets the stop reason, `@hang` never
 * answers; any other line is one message chunk.
 */
function scriptedReply(promptText) {
	const blocks = [];
	for (const line of readFileSync(process.env.FAKE_ACP_SCRIPT, "utf8").split("\n")) {
		if (line.trim() === "@reply") blocks.push({ when: undefined, lines: [] });
		else if (blocks.length === 0) continue;
		else if (line.startsWith("@when ")) blocks.at(-1).when = line.slice(6).trim();
		else blocks.at(-1).lines.push(line);
	}
	const block =
		blocks.find((candidate) => candidate.when !== undefined && promptText.includes(candidate.when)) ??
		blocks.find((candidate) => candidate.when === undefined);
	return block === undefined ? [] : block.lines;
}

function scriptedTurn(request) {
	const sessionId = request.params.sessionId;
	const lines = scriptedReply(request.params.prompt[0].text);
	const stop = lines.find((line) => line.startsWith("@stop "))?.slice(6).trim() ?? "end_turn";
	const seen = new Set();
	for (const line of lines) {
		if (line === "@hang") return;
		if (line.startsWith("@thought ")) {
			update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: line.slice(9) } });
		} else if (line.startsWith("@tool ")) {
			const [, toolCallId, status, title] = /^@tool (\S+) (\S+) (.*)$/.exec(line) ?? [];
			const kind = seen.has(toolCallId) ? "tool_call_update" : "tool_call";
			seen.add(toolCallId);
			update(sessionId, { sessionUpdate: kind, toolCallId, title: title === "-" ? undefined : title, status });
		} else if (line.startsWith("@stop ") || line.trim().length === 0) {
			continue;
		} else {
			update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${line}\n` } });
		}
	}
	update(sessionId, { sessionUpdate: "usage_update", _meta: { promptTokens: 11, completionTokens: 4, totalTokens: 15 } });
	send({ jsonrpc: "2.0", id: request.id, result: { stopReason: stop } });
}

/** Byte-faithful lane fixtures; the legacy anonymous scripted mode above is unchanged. */
function exactTurn(request) {
	const prompt = request.params.prompt[0].text;
	if (process.env.FAKE_ACP_RECEIVED_LOG) {
		appendFileSync(process.env.FAKE_ACP_RECEIVED_LOG, JSON.stringify(prompt) + "\n");
	}
	const spec = JSON.parse(readFileSync(process.env.FAKE_ACP_SCRIPT, "utf8"));
	const reply = spec.find((candidate) => candidate.when !== undefined && prompt.includes(candidate.when))
		?? spec.find((candidate) => candidate.when === undefined);
	if (reply === undefined) throw new Error("fixture has no matching reply");
	if (process.env.FAKE_ACP_PROMPT_LOG) appendFileSync(process.env.FAKE_ACP_PROMPT_LOG, `${process.pid}\n`);
	if (reply.forbid !== undefined && prompt.includes(reply.forbid)) throw new Error("fixture received forbidden replay text");
	const result = prompt.match(/^tool result for read: ([a-f0-9]+)$/m)?.[1];
	const lines = (reply.updates ?? []).map(({ sessionId = SESSION_ID, ...body }) =>
		JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } }));
	if (reply.historyResult && result === undefined) throw new Error("fixture did not receive the actual read result");
	if (reply.text !== undefined || reply.historyResult || reply.quoteDerived) {
		let text = reply.historyResult ? `FINAL_ANSWER\n${result}` : reply.text;
		if (reply.quoteDerived) {
			const canary = [...prompt.matchAll(/\bQuote fixture:([a-f0-9]{24})\b/g)].at(-1)?.[1];
			if (!canary) throw new Error("fixture did not receive the fresh input canary");
			const answer = createHash("sha256").update(canary).digest("hex");
			text = `FINAL_ANSWER\n<unavailable-tool-call name="gone">${answer}</unavailable-tool-call>`;
		}
		const envelope = {
			jsonrpc: "2.0", method: "session/update",
			params: { sessionId: SESSION_ID, update: {
				sessionUpdate: "agent_message_chunk", messageId: "m",
				content: { type: "text", text },
			} },
		};
		let line = JSON.stringify(envelope);
		if (reply.escapeText) {
			let escaped = '"';
			for (let i = 0; i < text.length; i++) escaped += `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`;
			line = line.replace(JSON.stringify(text), () => `${escaped}"`);
		}
		if (reply.frameBytes !== undefined) {
			line += " ".repeat(reply.frameBytes - Buffer.byteLength(line));
		}
		lines.push(line);
	}
	if (reply.rawBefore !== undefined) lines.push(reply.rawBefore);
	if (reply.rawBreach !== undefined) {
		process.stdout.write(Buffer.alloc(reply.rawBreach, 0x20));
		return;
	}
	if (reply.rawBeforeHex !== undefined) process.stdout.write(Buffer.from(reply.rawBeforeHex, "hex"));
	lines.push(JSON.stringify({
		jsonrpc: "2.0", id: request.id,
		...(reply.response ?? { result: { stopReason: "end_turn" } }),
	}));
	if (reply.rawAfter !== undefined) lines.push(reply.rawAfter);
	const tail = `${lines.join("\n")}\n`;
	if (reply.exitTail !== undefined) {
		const bytes = reply.exitTail === "unfinished"
			? `${lines[0]}\n{"jsonrpc":"2.0","method":"session/update","params":`
			: reply.exitTail === "unanswered" ? `${lines[0]}\n` : tail;
		process.stdout.write(bytes, () => {
			appendFileSync(process.env.FAKE_ACP_TAIL_LOG, JSON.stringify({ pid: process.pid, bytes: Buffer.byteLength(bytes) }) + "\n");
			if (reply.inheritedStdout) {
				const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "inherit", "ignore"] });
				writeFileSync(process.env.FAKE_ACP_HOLDER_PID, String(holder.pid));
				holder.unref();
			}
			if (reply.signalExit) process.kill(process.pid, "SIGTERM");
			else process.exit(0);
		});
		return;
	}
	if (reply.collateral !== undefined) {
		// One true half-close with the peer's stdout still open. Release comes only after
		// the test observes the actual tagged write to the closed input fail.
		const release = process.env.FAKE_ACP_RELEASE;
		const watcher = watch(dirname(release), (_event, file) => {
			if (file !== basename(release)) return;
			watcher.close();
			const bytes = reply.collateral === "partial" ? tail.split("\n")[0] + '\n{"jsonrpc":'
				: reply.collateral === "unanswered" ? tail.split("\n")[0] + "\n" : tail;
			process.stdout.write(bytes, () => process.exit(0));
		});
		closeSync(0);
		send({ jsonrpc: "2.0", id: request.id, method: "unsupported" });
		return;
	}
	process.stdout.write(reply.rawAfterHex === undefined
		? tail
		: Buffer.concat([Buffer.from(tail), Buffer.from(reply.rawAfterHex, "hex")]));
}

const appliedConfig = [];
let booleanOptionsNegotiated = false;

/** The `config` turn: every session/set_config_option value this session applied, one line each. */
function configTurn(request) {
	const sessionId = request.params.sessionId;
	const lines = appliedConfig.length === 0 ? ["NO-CONFIG"] : appliedConfig;
	for (const line of lines) {
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${line}\n` } });
	}
	settlePrompt(request);
}

function handleRequest(request) {
	if (request.method === "initialize") {
		if (MODE === "no-init") return;
		booleanOptionsNegotiated = request.params.clientCapabilities?.session?.configOptions?.boolean != null;
		if (MODE === "strict-init") {
			const capabilities = request.params.clientCapabilities ?? {};
			if (Object.keys(capabilities).some((name) => name !== "session") ||
				Object.keys(capabilities.session ?? {}).some((name) => name !== "configOptions") ||
				Object.keys(capabilities.session?.configOptions ?? {}).some((name) => name !== "boolean") || request.params.protocolVersion !== 1) {
				send({
					jsonrpc: "2.0",
					id: request.id,
					error: { code: -32602, message: "strict test agent accepts only boolean config capability" },
				});
				return;
			}
		}
		send({
			jsonrpc: "2.0",
			id: request.id,
			result: {
				protocolVersion: MODE === "future" ? 2 : 1,
				agentCapabilities: {},
				authMethods: [],
			},
		});
		return;
	}
	if (request.method === "session/new") {
		if (MODE === "auth-refuse") {
			send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Vibe authentication required: run vibe --setup" } });
			return;
		}
		if (MODE === "config") {
			// Advertises a model option the way an ACP v1 agent does, so a client can pin by id.
			send({
				jsonrpc: "2.0",
				id: request.id,
				result: {
					sessionId: SESSION_ID,
					configOptions: [
						{ id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
						...(booleanOptionsNegotiated ? [{ id: "brave_mode", name: "Brave Mode", type: "boolean", currentValue: false }] : []),
					],
				},
			});
			return;
		}
		send({ jsonrpc: "2.0", id: request.id, result: { sessionId: SESSION_ID } });
		return;
	}
	if (request.method === "session/set_config_option") {
		if (process.env.FAKE_ACP_CONFIG_LOG && request.params.configId === "max_turns") {
			appendFileSync(process.env.FAKE_ACP_CONFIG_LOG, `${JSON.stringify({ pid: process.pid, id: request.id })}\n`);
		}
		if (MODE === "config-stall") return;
		if (MODE === "config-refuse") {
			send({
				jsonrpc: "2.0",
				id: request.id,
				error: { code: -32602, message: `Unknown model: ${String(request.params.value)}` },
			});
			return;
		}
		if (MODE === "config") {
			const { configId, value, type } = request.params;
			if (typeof value === "boolean" && (!booleanOptionsNegotiated || type !== "boolean")) {
				send({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Boolean option not negotiated" } });
				return;
			}
			appliedConfig.push(`CONFIG ${configId}=${String(value)} type=${type ?? "-"}`);
			send({ jsonrpc: "2.0", id: request.id, result: { configOptions: [] } });
			return;
		}
	}
	if (request.method === "session/prompt") {
		if (MODE === "dead-stdin") {
			// Close the read end's fd for real: stream destroy() leaves the kernel pipe open, so the
			// client's response to this unsupported request hits EPIPE while a prompt is pending.
			closeSync(0);
			send({ jsonrpc: "2.0", id: 901, method: "unsupported" });
			return;
		}
		if (MODE === "die") process.exit(3);
		if (MODE === "hang") return;
		if (MODE === "stream" || MODE === "stream-hang") {
			streamTurn(request);
			return;
		}
		if (MODE === "coalesced") {
			coalescedTurn(request);
			return;
		}
		if (MODE === "long-stream") {
			longStreamTurn(request);
			return;
		}
		if (MODE === "many-tools") {
			manyToolsTurn(request);
			return;
		}
		if (MODE === "scripted") {
			scriptedTurn(request);
			return;
		}
		if (MODE === "exact") {
			exactTurn(request);
			return;
		}
		if (MODE === "config") {
			configTurn(request);
			return;
		}
		if (MODE === "permission" || MODE === "no-reject") {
			const sessionId = request.params.sessionId;
			const options =
				MODE === "no-reject"
					? [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }]
					: [
							{ optionId: "allow-once", name: "Allow", kind: "allow_once" },
							{ optionId: "reject-once", name: "Deny", kind: "reject_once" },
						];
			send({
				jsonrpc: "2.0",
				id: 900,
				method: "session/request_permission",
				params: { sessionId, options },
			});
			pendingPermission = request;
			return;
		}
		finishPrompt(request);
		return;
	}
	if (request.method === "session/close") {
		if (process.env.FAKE_ACP_CLOSE_RECEIPT !== undefined) {
			writeFileSync(process.env.FAKE_ACP_CLOSE_RECEIPT, `${process.pid}\n`);
			return;
		}
		if (MODE === "close-stall") return;
		if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result: {} });
		process.exit(0);
		return;
	}
	send({ jsonrpc: "2.0", id: request.id, result: {} });
}

let pendingPermission = undefined;

function handleClientResponse(response) {
	if (response.id === 900 && PERMISSION_LOG !== undefined) {
		appendFileSync(PERMISSION_LOG, `${JSON.stringify(response)}\n`);
	}
	if (response.id === 900 && pendingPermission !== undefined) {
		const sessionId = pendingPermission.params.sessionId;
		let outcome = "none";
		let optionId = "none";
		let error = "none";
		if (response.result?.outcome?.outcome !== undefined) {
			outcome = response.result.outcome.outcome;
			optionId = response.result.outcome.optionId ?? "none";
		} else if (response.error !== undefined) {
			error = String(response.error.code);
		}
		update(sessionId, { sessionUpdate: "agent_message_chunk", content: { text: `PERM:${outcome}:${optionId}:${error}:` } });
		finishPrompt(pendingPermission);
		pendingPermission = undefined;
	}
}

if (MODE === "garbage") {
	// Junk the client must tolerate without parsing: not JSON at all, then JSON
	// values that are not objects.
	process.stdout.write("this line is not json\n");
	process.stdout.write("null\n");
	process.stdout.write("42\n");
	process.stdout.write('"a json string"\n');
}

// A fixture the test forgot to stop exits with the test process: when the
// parent dies, stdin reaches EOF and the agent must not linger. Self-destroying
// (dead-stdin) emits close, not end, so that mode is unaffected.
process.stdin.on("end", () => process.exit(0));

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
