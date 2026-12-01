#!/usr/bin/env node

// Channel-3-style QA for the builtin `acp` tool (Agent Client Protocol delegation).
// --self-test: fake ACP agent fixture over real stdio JSON-RPC, zero tokens.
// --live: the real external agent at $HOME/.local/bin/vibe-acp; opt-in via SENPI_ACP_LIVE=1
//         because it spends that agent's own model subscription (that is the point of the lane).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
// A per-run nonce the live agent must echo, so an `acp` error string can never count as live success.
const LIVE_NONCE = `ACP-LIVE-${process.pid.toString(36)}-${Date.now().toString(36)}`;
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
		checks.ok("CLI completed the acp tool loop", !result.timedOut && result.code === 0, `code=${result.code}`);
		checks.ok("two model turns served (loop iterated)", server.requests.length >= 2, `requests=${server.requests.length}`);
		const results = toolResultContent(server, 1);
		checks.ok(
			"acp tool result reached the model",
			results.length >= 1 && results[0].length > 0,
			`toolResults=${results.length}`,
		);
		if (!live) {
			checks.ok(
				"fixture agent answer surfaced",
				results.length >= 1 && results[0].includes("FAKE-ACP-OK") && results[0].includes(FIXTURE_PROMPT),
				results[0]?.slice(0, 120) ?? "none",
			);
		} else {
			checks.ok(
				"live agent echoed the run nonce",
				results.length >= 1 && results[0].includes(LIVE_NONCE),
				results[0]?.slice(0, 120) ?? "none",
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
						toolResults: results.map((content) => content.slice(0, 2000)),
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

const argv = process.argv.slice(2);
if (argv[0] === "--self-test") {
	installCleanupHooks();
	driveAcpToolTurn({
		acpServer: fixtureServer(),
		prompt: FIXTURE_PROMPT,
		timeoutMs: 120000,
		evidenceSlug: flagValue(argv, "--evidence"),
		live: false,
	}).then((pass) => process.exit(pass ? 0 : 1), (error) => {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exit(1);
	});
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
