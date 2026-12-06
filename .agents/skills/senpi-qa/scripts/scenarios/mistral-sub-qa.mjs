#!/usr/bin/env node

// Channel-3-style QA for the builtin `mistral-sub` provider lane (Mistral's Vibe harness run as
// an ACP agent). --self-test drives the real CLI from source with the session model on the lane
// and a stand-in `vibe-acp` that runs the fake ACP agent fixture: zero tokens, no credentials.
// It proves the CLI-side contract the unit suite cannot: registration and ambient availability
// in a real session, the per-model Vibe home under the sandboxed agent dir with the login
// store linked, the pin applied before the prompt, the reply reaching the CLI output, and a
// clear failure when `vibe-acp` is missing.

import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createChecks,
	evidenceDir,
	guardRealAuth,
	installCleanupHooks,
	makeSandbox,
	repoRoot,
	runCli,
} from "../lib/common.mjs";
import { checkRealAuthUnchanged, hermeticEnv } from "../lib/mock-loop-support.mjs";

const MODEL_ID = "mistral-large-4-0";
const CLI_TIMEOUT_MS = 180_000;
const LANE_ARGS = ["--provider", "mistral-sub", "--model", MODEL_ID, "--no-context-files", "--no-extensions", "--print"];

function flagValue(argv, flag) {
	const index = argv.indexOf(flag);
	return index === -1 ? undefined : argv[index + 1];
}

/** A `vibe-acp` stand-in: records the home and key it was spawned with, then runs the fixture in `config` mode. */
function writeFakeVibeAcp(dir) {
	const fixture = join(repoRoot(), "packages", "coding-agent", "test", "fixtures", "fake-acp-agent.mjs");
	const bin = join(dir, "vibe-acp.mjs");
	const envLog = join(dir, "vibe-env.txt");
	writeFileSync(
		bin,
		[
			`#!${process.execPath}`,
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(envLog)}, (process.env.VIBE_HOME ?? "-") + "\\n" + (process.env.MISTRAL_API_KEY ?? "-") + "\\n");`,
			'process.env.FAKE_ACP_MODE = "config";',
			`await import(${JSON.stringify(pathToFileURL(fixture).href)});`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { bin, envLog };
}

/** The first assistant message the CLI recorded for the lane, read before the sandbox goes away. */
function laneAssistantMessage(sessionDir) {
	const files = [];
	(function walk(dir) {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (path.endsWith(".jsonl")) files.push(path);
		}
	})(sessionDir);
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
			if (entry?.type === "message" && message?.role === "assistant" && message.provider === "mistral-sub") return message;
		}
	}
	return undefined;
}

function saveEvidence(slug, name, result, extra = {}) {
	if (!slug) return;
	const dir = evidenceDir(slug);
	writeFileSync(join(dir, `${name}-stdout.txt`), result.stdout);
	writeFileSync(join(dir, `${name}-stderr.txt`), result.stderr);
	writeFileSync(
		join(dir, `${name}-summary.json`),
		JSON.stringify(
			{
				command: `node .agents/skills/senpi-qa/scripts/scenarios/mistral-sub-qa.mjs ${process.argv.slice(2).join(" ")}`,
				code: result.code,
				timedOut: result.timedOut,
				...extra,
			},
			null,
			2,
		),
	);
}

async function driveLaneTurn({ evidenceSlug }) {
	const checks = createChecks("mistral-sub-qa.mjs --self-test (lane turn)");
	const guard = guardRealAuth();
	const box = makeSandbox("mistral-sub-qa");
	try {
		const fake = writeFakeVibeAcp(box.dir);
		const vibeHome = join(box.dir, "vibe-home");
		mkdirSync(vibeHome, { recursive: true, mode: 0o700 });
		const store = join(vibeHome, ".env");
		writeFileSync(store, "MISTRAL_API_KEY=qa-store-not-real\n", { mode: 0o600 });
		const env = { ...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: fake.bin, VIBE_HOME: vibeHome };
		const result = await runCli([...LANE_ARGS, "List the config options you were given."], { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
		const message = laneAssistantMessage(box.sessionDir);
		const home = join(box.agentDir, "mistral-sub", MODEL_ID);
		const reply = "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-";
		const spawned = existsSync(fake.envLog) ? readFileSync(fake.envLog, "utf8").split("\n") : [];
		checks.ok("CLI completed the lane turn", !result.timedOut && result.code === 0, `code=${result.code}`);
		checks.ok("the agent's reply reached the CLI output", result.stdout.includes(reply), JSON.stringify(result.stdout.slice(0, 160)));
		checks.ok(
			"session record holds the lane's assistant message",
			message !== undefined && message.stopReason === "stop" && message.model === MODEL_ID,
			message === undefined ? "no mistral-sub assistant message" : `stopReason=${message.stopReason} model=${message.model}`,
		);
		checks.ok(
			"per-model Vibe home created under the agent dir with the pin and every tool disabled",
			existsSync(join(home, "config.toml")) &&
				readFileSync(join(home, "config.toml"), "utf8") === `active_model = "${MODEL_ID}"\ndisabled_tools = ["*"]\n`,
			existsSync(join(home, "config.toml")) ? readFileSync(join(home, "config.toml"), "utf8") : "no home",
		);
		checks.ok(
			"the login store is linked into the home, never copied",
			existsSync(join(home, ".env")) && readlinkSync(join(home, ".env")) === store,
			existsSync(join(home, ".env")) ? readlinkSync(join(home, ".env")) : "no .env",
		);
		checks.ok(
			"vibe-acp spawned exactly once under the model's home with no key forwarded",
			spawned.length === 3 && spawned[0] === home && spawned[1] === "-",
			JSON.stringify(spawned),
		);
		checkRealAuthUnchanged(checks, guard);
		saveEvidence(evidenceSlug, "lane", result, {
			spawnedWith: spawned,
			home,
			assistant: message === undefined ? null : { stopReason: message.stopReason, model: message.model },
		});
		if (result.code !== 0 || result.timedOut) process.stderr.write(`\n--- stderr tail ---\n${result.stderr.slice(-1500)}\n`);
		return checks.finish();
	} finally {
		box.cleanup();
	}
}

/** Without `vibe-acp` the lane must refuse clearly at the CLI, never fall back to a real Mistral call. */
async function driveMissingAgentTurn({ evidenceSlug }) {
	const checks = createChecks("mistral-sub-qa.mjs --self-test (missing vibe-acp)");
	const guard = guardRealAuth();
	const box = makeSandbox("mistral-sub-qa-missing");
	try {
		const env = { ...hermeticEnv(box.env), VIBE_HOME: join(box.dir, "vibe-home") };
		delete env.MISTRAL_VIBE_ACP_BIN;
		// A PATH with no vibe-acp anywhere: only the runtime's own bin dir and the system dirs.
		env.PATH = [dirname(process.execPath), "/usr/bin", "/bin"].filter(Boolean).join(delimiter);
		const result = await runCli([...LANE_ARGS, "go"], { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
		const output = result.stdout + result.stderr;
		checks.ok("CLI refused the lane turn without vibe-acp", !result.timedOut && result.code !== 0, `code=${result.code}`);
		checks.ok("the refusal names the lane or its model", output.includes("mistral-sub"), JSON.stringify(output.slice(0, 200)));
		checks.ok("no agent reply was produced", !output.includes("CONFIG model="), JSON.stringify(output.slice(0, 120)));
		checks.ok("no Vibe home was created", !existsSync(join(box.agentDir, "mistral-sub")), "");
		checkRealAuthUnchanged(checks, guard);
		saveEvidence(evidenceSlug, "missing-agent", result);
		if (result.code === 0) process.stderr.write(`\n--- stdout ---\n${result.stdout.slice(-1500)}\n`);
		return checks.finish();
	} finally {
		box.cleanup();
	}
}

const argv = process.argv.slice(2);
if (argv[0] === "--self-test") {
	installCleanupHooks();
	const evidenceSlug = flagValue(argv, "--evidence");
	driveLaneTurn({ evidenceSlug })
		.then((lane) => driveMissingAgentTurn({ evidenceSlug }).then((missing) => lane && missing))
		.then(
			(pass) => process.exit(pass ? 0 : 1),
			(error) => {
				process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
				process.exit(1);
			},
		);
} else {
	process.stderr.write("usage: node mistral-sub-qa.mjs --self-test [--evidence <slug>]\n");
	process.exit(2);
}
