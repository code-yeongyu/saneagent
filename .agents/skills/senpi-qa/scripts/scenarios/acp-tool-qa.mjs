#!/usr/bin/env node

// Channel-3-style QA for the builtin `acp` tool (Agent Client Protocol delegation).
// --self-test: fake ACP agent fixture over real stdio JSON-RPC, zero tokens, plus a
//              deterministic error-only negative control the success oracle must
//              reject (PR #7954 gate blocker C19: an error message quoting the run
//              nonce is not a successful turn).
// --live: the real external agent at $HOME/.local/bin/vibe-acp; opt-in via SENPI_ACP_LIVE=1
//         because it spends that agent's own model subscription (that is the point of the lane).

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createChecks,
	evidenceDir,
	guardRealAuth,
	installCleanupHooks,
	makeSandbox,
	repoRoot,
	runCli,
} from "../lib/common.mjs";
import { checkRealAuthUnchanged, hermeticEnv, writeMockModelsJson } from "../lib/mock-loop-support.mjs";
import { startFakeModelServer } from "../lib/fake-model-server.mjs";

const FIXTURE_PROMPT = "ACP-QA-FIXTURE-PROBE";
const FINAL_MARKER = "Done: the agent answered";
// Per-run nonces the delegated agent must echo. A nonce alone cannot certify a successful
// turn: an `acp` error string can quote the submitted prompt and carry the nonce (C19), so
// the success oracle also requires isError=false from the CLI's own session record.
const LIVE_NONCE = `ACP-LIVE-${process.pid.toString(36)}-${Date.now().toString(36)}`;
const ERROR_CONTROL_NONCE = `ACP-ERR-${process.pid.toString(36)}-${(Date.now() + 1).toString(36)}`;
const ACP_LIVE_TIMEOUT_MS = 600_000;
// Room for initialize, session setup, and the model loop around the tool's own timeout.
const CLI_SETUP_SLACK_MS = 120_000;

function writeProjectAcpConfig(cwd, server) {
	const configDir = join(cwd, ".senpi");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		join(configDir, "acp.json"),
		JSON.stringify({ servers: { qa: server } }, null, 2),
	);
}

function fixtureServer() {
	const fixturePath = join(
		repoRoot(),
		"packages",
		"coding-agent",
		"test",
		"fixtures",
		"fake-acp-agent.mjs",
	);
	return { command: [process.execPath, fixturePath] };
}

function errorPeerServer() {
	// The error-only negative-control peer: initialize and session/new succeed, then
	// every session/prompt fails with a -32602 whose message quotes the prompt verbatim.
	const peerPath = fileURLToPath(new URL("./acp-error-peer.mjs", import.meta.url));
	return { command: [process.execPath, peerPath] };
}

function toolResultContent(server, fromIndex) {
	const contents = [];
	for (const request of server.requests.slice(fromIndex)) {
		for (const message of request.messages ?? []) {
			if (message.role === "tool" && typeof message.content === "string" && message.content.length > 0) {
				contents.push(message.content);
			}
		}
	}
	return contents;
}

/**
 * Pair every `acp` toolCall in the CLI-written session JSONL with the toolResult that
 * closed exactly that toolCallId. The provider wire loses the success bit, so this
 * record is the oracle's only trustworthy source for it.
 */
function sessionAcpTurns(sessionDir) {
	const files = [];
	(function walk(dir) {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (path.endsWith(".jsonl")) files.push(path);
		}
	})(sessionDir);
	const acpCalls = new Map();
	const resultsById = new Map();
	for (const file of files) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (line.trim().length === 0) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const message = entry?.message;
			if (entry?.type !== "message" || message === undefined) continue;
			if (message.role === "assistant") {
				for (const part of Array.isArray(message.content) ? message.content : []) {
					if (part?.type === "toolCall" && part.name === "acp" && typeof part.id === "string") {
						acpCalls.set(part.id, typeof part.arguments?.prompt === "string" ? part.arguments.prompt : "");
					}
				}
			} else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
				resultsById.set(message.toolCallId, {
					isError: message.isError,
					text: (Array.isArray(message.content) ? message.content : [])
						.map((part) => (typeof part?.text === "string" ? part.text : ""))
						.join(""),
					details: message.details,
				});
			}
		}
	}
	const turns = [];
	for (const [callId, prompt] of acpCalls) {
		turns.push({ callId, prompt, result: resultsById.get(callId) });
	}
	return turns;
}

/**
 * The success oracle for the acp turn whose prompt carried `marker`: the CLI session
 * record must hold a toolResult for exactly that toolCallId with isError=false. An
 * error message that quotes the prompt (echoing the marker) must never count as a
 * successful turn (PR #7954 gate blocker C19).
 */
function acpTurnSucceeded(turns, marker) {
	const turn = turns.find((candidate) => candidate.prompt.includes(marker));
	return turn?.result !== undefined && turn.result.isError === false;
}

async function driveAcpToolTurn({ acpServer, prompt, timeoutMs, evidenceSlug, live }) {
	const checks = createChecks(`acp-tool-qa.mjs ${live ? "--live" : "--self-test"}`);
	const guard = guardRealAuth();
	const box = makeSandbox("acp-tool-qa");
	const server = await startFakeModelServer({
		turns: [{ toolCalls: [{ name: "acp", args: { prompt } }] }, { text: FINAL_MARKER }],
	});
	try {
		writeMockModelsJson(box.agentDir, server, "openai-completions");
		writeProjectAcpConfig(box.cwd, acpServer);
		const result = await runCli(
			[
				"--provider",
				"mock",
				"--model",
				"mock-model",
				"--no-context-files",
				"--no-extensions",
				"--approve",
				"--print",
				"Call the acp tool and report the output.",
			],
			{ env: hermeticEnv(box.env), cwd: box.cwd, timeoutMs },
		);
		// Read the session record before the sandbox cleanup deletes it.
		const turns = sessionAcpTurns(box.sessionDir);
		const turn = turns.find((candidate) => candidate.prompt.includes(live ? LIVE_NONCE : FIXTURE_PROMPT));
		const providerToolTexts = toolResultContent(server, 1);
		checks.ok("CLI completed the acp tool loop", !result.timedOut && result.code === 0, `code=${result.code}`);
		checks.ok("two model turns served (loop iterated)", server.requests.length >= 2, `requests=${server.requests.length}`);
		checks.ok(
			"acp tool result reached the model",
			providerToolTexts.length >= 1 && providerToolTexts[0].length > 0,
			`toolResults=${providerToolTexts.length}`,
		);
		checks.ok(
			"acp tool result recorded in session record",
			turn !== undefined && turn.result !== undefined,
			turn === undefined ? "no acp toolCall" : `toolCallId=${turn.callId} paired=${turn.result !== undefined}`,
		);
		checks.ok(
			"acp turn succeeded (isError false in session record)",
			acpTurnSucceeded(turns, live ? LIVE_NONCE : FIXTURE_PROMPT),
			turn?.result !== undefined ? `isError=${turn.result.isError}` : "no paired toolResult",
		);
		if (!live) {
			checks.ok(
				"fixture agent answer surfaced",
				turn?.result !== undefined &&
					turn.result.text.includes("FAKE-ACP-OK") &&
					turn.result.text.includes(FIXTURE_PROMPT),
				turn?.result?.text.slice(0, 120) ?? "none",
			);
		} else {
			checks.ok(
				"live agent echoed the run nonce",
				turn?.result !== undefined && turn.result.text.includes(LIVE_NONCE),
				turn?.result?.text.slice(0, 120) ?? "none",
			);
		}
		checks.ok("final assistant text returned", (result.stdout + result.stderr).includes(FINAL_MARKER), FINAL_MARKER);
		checkRealAuthUnchanged(checks, guard);
		if (evidenceSlug) {
			const dir = evidenceDir(evidenceSlug);
			writeFileSync(join(dir, "acp-tool-qa-stdout.txt"), result.stdout);
			writeFileSync(join(dir, "acp-tool-qa-stderr.txt"), result.stderr);
			writeFileSync(
				join(dir, "summary.json"),
				JSON.stringify(
					{
						command: `node .agents/skills/senpi-qa/scripts/scenarios/acp-tool-qa.mjs ${process.argv.slice(2).join(" ")}`,
						requests: server.requests.length,
						toolResults: providerToolTexts.map((content) => content.slice(0, 2000)),
						sessionAcpTurns: turns,
						turnSucceeded: acpTurnSucceeded(turns, live ? LIVE_NONCE : FIXTURE_PROMPT),
						live,
					},
					null,
					2,
				),
			);
			process.stderr.write(`evidence: ${dir}\n`);
		}
		if (result.code !== 0 || result.timedOut) {
			process.stderr.write(`\n--- stderr tail ---\n${result.stderr.slice(-1500)}\n`);
		}
		return checks.finish();
	} finally {
		await server.stop();
		box.cleanup();
	}
}

/**
 * Negative control (PR #7954 gate blocker C19): drive the real CLI against the
 * error-only peer. Its JSON-RPC error quotes the prompt, so the tool result text
 * carries the run nonce while the turn itself failed. The guard checks pin the
 * rejection to that exact cause; the final check then requires the very oracle
 * that gates the positive run to classify this outcome as NOT successful.
 */
async function driveErrorControlTurn({ evidenceSlug }) {
	const checks = createChecks("acp-tool-qa.mjs --self-test (error-only negative control)");
	const guard = guardRealAuth();
	const box = makeSandbox("acp-tool-qa");
	const server = await startFakeModelServer({
		turns: [
			{
				toolCalls: [
					{
						name: "acp",
						args: {
							prompt: `Reply with a single short sentence and include the marker ${ERROR_CONTROL_NONCE} verbatim.`,
						},
					},
				],
			},
			{ text: FINAL_MARKER },
		],
	});
	try {
		writeMockModelsJson(box.agentDir, server, "openai-completions");
		writeProjectAcpConfig(box.cwd, errorPeerServer());
		const result = await runCli(
			[
				"--provider",
				"mock",
				"--model",
				"mock-model",
				"--no-context-files",
				"--no-extensions",
				"--approve",
				"--print",
				"Call the acp tool and report the output.",
			],
			{ env: hermeticEnv(box.env), cwd: box.cwd, timeoutMs: 120_000 },
		);
		// Read the session record before the sandbox cleanup deletes it.
		const turns = sessionAcpTurns(box.sessionDir);
		const turn = turns.find((candidate) => candidate.prompt.includes(ERROR_CONTROL_NONCE));
		const providerToolTexts = toolResultContent(server, 1);
		checks.ok(
			"error control: CLI completed the acp tool loop",
			!result.timedOut && result.code === 0,
			`code=${result.code}`,
		);
		checks.ok(
			"error control: acp tool result reached the model",
			providerToolTexts.length >= 1 && providerToolTexts[0].length > 0,
			`toolResults=${providerToolTexts.length}`,
		);
		checks.ok(
			"error control: acp tool result recorded in session record",
			turn !== undefined && turn.result !== undefined,
			turn === undefined ? "no acp toolCall" : `toolCallId=${turn.callId} paired=${turn.result !== undefined}`,
		);
		checks.ok(
			"error control: tool result is an error (isError true)",
			turn?.result !== undefined && turn.result.isError === true,
			turn?.result !== undefined ? `isError=${turn.result.isError}` : "no paired toolResult",
		);
		checks.ok(
			"error control: error text carries the run nonce",
			turn?.result !== undefined && turn.result.text.includes(ERROR_CONTROL_NONCE),
			turn?.result?.text.slice(0, 120) ?? "none",
		);
		checks.ok(
			"error control: success oracle rejects the error-only nonce echo",
			acpTurnSucceeded(turns, ERROR_CONTROL_NONCE) === false,
			turn?.result !== undefined ? `isError=${turn.result.isError}` : "no paired toolResult",
		);
		checks.ok(
			"error control: final assistant text returned",
			(result.stdout + result.stderr).includes(FINAL_MARKER),
			FINAL_MARKER,
		);
		checkRealAuthUnchanged(checks, guard);
		if (evidenceSlug) {
			const dir = evidenceDir(evidenceSlug);
			writeFileSync(join(dir, "acp-error-control-stdout.txt"), result.stdout);
			writeFileSync(join(dir, "acp-error-control-stderr.txt"), result.stderr);
			writeFileSync(
				join(dir, "acp-error-control-summary.json"),
				JSON.stringify(
					{
						command: `node .agents/skills/senpi-qa/scripts/scenarios/acp-tool-qa.mjs ${process.argv.slice(2).join(" ")}`,
						requests: server.requests.length,
						toolResults: providerToolTexts.map((content) => content.slice(0, 2000)),
						sessionAcpTurns: turns,
						turnSucceeded: acpTurnSucceeded(turns, ERROR_CONTROL_NONCE),
						expected: "rejected",
					},
					null,
					2,
				),
			);
			process.stderr.write(`evidence: ${dir}\n`);
		}
		if (result.code !== 0 || result.timedOut) {
			process.stderr.write(`\n--- stderr tail ---\n${result.stderr.slice(-1500)}\n`);
		}
		return checks.finish();
	} finally {
		await server.stop();
		box.cleanup();
	}
}

/** The genuine fixture positive and the error-only negative control must both hold. */
async function driveSelfTest(evidenceSlug) {
	const positive = await driveAcpToolTurn({
		acpServer: fixtureServer(),
		prompt: FIXTURE_PROMPT,
		timeoutMs: 120_000,
		evidenceSlug,
		live: false,
	});
	const errorControl = await driveErrorControlTurn({ evidenceSlug });
	return positive && errorControl;
}

const argv = process.argv.slice(2);
if (argv[0] === "--self-test") {
	installCleanupHooks();
	driveSelfTest(flagValue(argv, "--evidence")).then(
		(pass) => process.exit(pass ? 0 : 1),
		(error) => {
			process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
			process.exit(1);
		},
	);
} else if (argv[0] === "--live") {
	if (process.env.SENPI_ACP_LIVE !== "1") {
		process.stderr.write("--live is opt-in: set SENPI_ACP_LIVE=1 (it spends the external agent's subscription)\n");
		process.exit(2);
	}
	installCleanupHooks();
	const realHome = process.env.HOME;
	const command = [join(realHome ?? "/home", ".local", "bin", "vibe-acp")];
	driveAcpToolTurn({
		acpServer: {
			command,
			env: {
				HOME: realHome,
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				TMPDIR: process.env.TMPDIR ?? "/tmp",
				LANG: process.env.LANG ?? "C.UTF-8",
			},
			permission: "auto-approve",
			timeoutMs: ACP_LIVE_TIMEOUT_MS,
		},
		prompt: `Reply with a single short sentence confirming you received this task, and include the marker ${LIVE_NONCE} verbatim.`,
		// The runCli budget exceeds the ACP timeout so the tool's own timeout fires and reports first.
		timeoutMs: ACP_LIVE_TIMEOUT_MS + CLI_SETUP_SLACK_MS,
		evidenceSlug: flagValue(argv, "--evidence") ?? "acp-tool-live",
		live: true,
	}).then((pass) => process.exit(pass ? 0 : 1), (error) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exit(1);
	});
} else {
	process.stderr.write("usage: node acp-tool-qa.mjs --self-test | --live [--evidence <slug>]\n");
	process.exit(2);
}

function flagValue(argv, flag) {
	const index = argv.indexOf(flag);
	return index === -1 ? undefined : argv[index + 1];
}
