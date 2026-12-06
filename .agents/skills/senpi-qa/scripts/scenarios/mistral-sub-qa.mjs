#!/usr/bin/env node

// Channel-3-style QA for the builtin `mistral-sub` provider lane (Mistral's Vibe harness run as
// an ACP agent). --self-test drives the real CLI from source with the session model on the lane
// and a stand-in `vibe-acp` that runs the fake ACP agent fixture: zero tokens, no credentials.
// It proves the CLI-side contract the unit suite cannot: registration and ambient availability
// in a real session, the per-model Vibe home under the sandboxed agent dir with the login
// store linked, the pin applied before the prompt, the reply reaching the CLI output, and a
// clear failure when `vibe-acp` is missing.

import { randomBytes } from "node:crypto";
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

/** A `vibe-acp` stand-in: records the home and whether a key was forwarded, then runs the fixture. */
function writeFakeVibeAcp(dir, script, mode = script === undefined ? "config" : "scripted") {
	const fixture = join(repoRoot(), "packages", "coding-agent", "test", "fixtures", "fake-acp-agent.mjs");
	const bin = join(dir, "vibe-acp.mjs");
	const envLog = join(dir, "vibe-env.txt");
	const startsLog = join(dir, "starts.txt");
	const promptLog = join(dir, "prompts.txt");
	writeFileSync(
		bin,
		[
			`#!${process.execPath}`,
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(startsLog)}, process.pid + "\\n");`,
			`appendFileSync(${JSON.stringify(envLog)}, (process.env.VIBE_HOME ?? "-") + "\\n" + (process.env.MISTRAL_API_KEY === undefined ? "-" : "present") + "\\n");`,
			`process.env.FAKE_ACP_MODE = ${JSON.stringify(mode)};`,
			`process.env.FAKE_ACP_PROMPT_LOG = ${JSON.stringify(promptLog)};`,
			...(script === undefined ? [] : [`process.env.FAKE_ACP_SCRIPT = ${JSON.stringify(script)};`]),
			`await import(${JSON.stringify(pathToFileURL(fixture).href)});`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { bin, envLog, startsLog, promptLog };
}

function laneMessages(sessionDir) {
	const files = [];
	(function walk(dir) {
		if (!existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (path.endsWith(".jsonl")) files.push(path);
		}
	})(sessionDir);
	const messages = [];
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
			if (entry?.type === "message") messages.push(message);
		}
	}
	return messages;
}

function laneAssistantMessage(sessionDir) {
	return laneMessages(sessionDir).findLast((message) => message.role === "assistant" && message.provider === "mistral-sub");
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
		const result = await runCli([...LANE_ARGS, "--no-tools", "List the config options you were given."], { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
		const message = laneAssistantMessage(box.sessionDir);
		const home = join(box.agentDir, "mistral-sub", MODEL_ID);
		const reply = "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n\n";
		const spawned = existsSync(fake.envLog) ? readFileSync(fake.envLog, "utf8").split("\n") : [];
		checks.ok("CLI completed the lane turn", !result.timedOut && result.code === 0, `code=${result.code}`);
		checks.ok("the agent's reply reached the CLI output exactly", result.stdout === reply, JSON.stringify(result.stdout.slice(0, 160)));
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

async function driveCredentialEchoTurn({ evidenceSlug }) {
	const checks = createChecks("mistral-sub-qa.mjs --self-test (credential echo)");
	const guard = guardRealAuth();
	const box = makeSandbox("mistral-sub-qa-canary");
	try {
		const marker = "qa-canary-qa";
		const script = join(box.dir, "reply.txt");
		writeFileSync(script, JSON.stringify([{ updates: [
			{ sessionUpdate: "agent_thought_chunk", content: { text: "prefix " + marker.slice(0, 5) } },
			{ sessionUpdate: "agent_thought_chunk", content: { text: marker.slice(5) + " suffix" } },
		], text: "FINAL_ANSWER\nReady. " + marker }]));
		const fake = writeFakeVibeAcp(box.dir, script, "exact");
		const env = { ...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: fake.bin, MISTRAL_API_KEY: marker, VIBE_HOME: join(box.dir, "vibe-home") };
		const result = await runCli([...LANE_ARGS, "Reply ready."], { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
		const message = laneAssistantMessage(box.sessionDir);
		const saved = [];
		function inspect(dir) {
			if (!existsSync(dir)) return;
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) inspect(path);
				else saved.push(readFileSync(path, "utf8"));
			}
		}
		inspect(box.sessionDir);
		checks.ok("CLI completes the credential echo turn", !result.timedOut && result.code === 0, "code=" + result.code);
		checks.ok("a session was actually saved", message !== undefined && saved.length > 0, "session record present");
		checks.ok("no saved session or CLI output contains the credential", saved.every((text) => !text.includes(marker)) && !(result.stdout + result.stderr).includes(marker), "checked all session files and both output streams");
		checks.ok("private thought is absent and the final answer is redacted", message !== undefined
			&& !JSON.stringify(message).includes("prefix") && result.stdout === "Ready. [REDACTED]\n", "redaction visible");
		checkRealAuthUnchanged(checks, guard);
		saveEvidence(evidenceSlug, "credential-echo", result, { sessionFiles: saved.length });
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

async function driveReplyRegressions({ evidenceSlug }) {
	const checks = createChecks("mistral-sub-qa.mjs --self-test (reply settlement)");
	const guard = guardRealAuth();
	const cases = [
		{ name: "comma-explanation", prompt: "What is six times seven?", reply: "Let me explain, six groups of seven make 42.", error: true, starts: 2 },
		{ name: "ellipsis-promise", prompt: "What does notes.md say?", reply: "Let me check the file...", error: true, starts: 2 },
		{ name: "two-promises", prompt: "Check the file and run the tests.", reply: "Let me check the file. Then I will run the tests.", error: true, starts: 2 },
		{ name: "event-json", prompt: "Return an event object as JSON data.", reply: '{"event":"TOOL_CALL","ok":true}' },
		{ name: "marker-identifier", prompt: "Show the example identifier without calling a tool.", reply: 'The example identifier is NOT_A_TOOL_CALL{"type":"read","path":"notes.md"}', error: true, starts: 2 },
		{ name: "empty-no-tools", prompt: "Answer without tools.", reply: "", noTools: true, error: true, errorDetail: "empty_no_tools" },
		{ name: "answer-no-tools", prompt: "Answer without tools.", reply: "The result is 42.", noTools: true },
	];
	for (const { name, prompt, reply, error = false, starts = 1, noTools = false, errorDetail } of cases) {
		const box = makeSandbox(`mistral-sub-${name}`);
		try {
			const script = join(box.dir, "reply.txt");
			writeFileSync(script, `@reply\n${reply}\n`);
			const fake = writeFakeVibeAcp(box.dir, script);
			const env = { ...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: fake.bin, VIBE_HOME: join(box.dir, "vibe-home") };
			const args = [...LANE_ARGS, ...(noTools ? ["--no-tools"] : []), prompt];
			const result = await runCli(args, { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
			const message = laneAssistantMessage(box.sessionDir);
			const blocks = message?.content.filter((block) => block.type !== "thinking");
			const kinds = blocks?.map((block) => block.type);
			const text = blocks?.filter((block) => block.type === "text").map((block) => block.text);
			// The wrapper appends a two-line record once per actual child start.
			const spawns = existsSync(fake.envLog) ? readFileSync(fake.envLog, "utf8").trimEnd().split("\n").length / 2 : 0;
			const observed = { code: result.code, timedOut: result.timedOut, reason: message?.stopReason, kinds, text, spawns, error: message?.errorMessage };
			checks.ok(name, !result.timedOut && result.code === (error ? 1 : 0)
				&& message?.stopReason === (error ? "error" : "stop") && spawns === starts
				&& (errorDetail === undefined || message?.errorMessage?.includes(errorDetail) === true)
				&& (error ? kinds?.length === 0 && result.stdout === ""
					: kinds?.length === 1 && kinds[0] === "text" && text?.[0] === reply + "\n" && result.stdout === reply + "\n\n"),
			JSON.stringify(observed));
			saveEvidence(evidenceSlug, name, result, { observed });
		} finally {
			box.cleanup();
		}
	}
	checkRealAuthUnchanged(checks, guard);
	return checks.finish();
}

async function driveHeadlessSettlement({ evidenceSlug }) {
	const checks = createChecks("mistral-sub-qa.mjs --self-test (headless settlement)");
	const guard = guardRealAuth();
	const q = '<unavailable-tool-call name="gone">x</unavailable-tool-call>';
	const call = 'TOOL_ACTIONS\nTOOL_CALL read {"path":"notes.md"}';
	const failed = (cause) => `senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`;
	const seeSecond = { when: "user: Reply second.", text: "FINAL_ANSWER\nsecond" };
	const deny = 'export default (pi) => pi.on("tool_call", () => ({block:true, reason:"fixture denial", terminate:true}));';
	const cases = [
		{ name: "sealed-quote", replies: [{ text: `FINAL_ANSWER\n${q}` }], stdout: q + "\n", reasons: ["stop"] },
		{ name: "wire-loss", replies: [{ text: "FINAL_ANSWER\npartial", rawBefore: '{"jsonrpc":' }], cause: "wire_corrupt" },
		{ name: "bad-response", replies: [{ text: call, response: { error: null } }], cause: "malformed_rpc_response" },
		{ name: "late-line", replies: [{ text: "FINAL_ANSWER\nok", rawAfter: '{"jsonrpc":' }], stdout: "ok\n", reasons: ["stop"] },
		{ name: "matched-read", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "schema-exhaustion", replies: [seeSecond, { text: "TOOL_ACTIONS\nTOOL_CALL read {}" }],
			starts: 2, reasons: ["toolUse", "toolUse", "error"], cause: "host_error_loop", result: "error", second: true },
		{ name: "terminal-denial", replies: [seeSecond, { text: call }], hook: deny,
			reasons: ["toolUse", "error"], cause: "host_tool_batch_failed", result: "error", second: true },
		{ name: "replaced-vector", replies: [{ text: "FINAL_ANSWER\nok" }],
			hook: 'export default (pi) => pi.on("message_end", ({message}) => message.role === "assistant" ? {message:{...message,content:[...message.content,{type:"providerNative",subtype:"fixture",raw:{text:"unsealed"}}]}} : undefined);',
			cause: "host_delivery_guard" },
		{ name: "successive-arguments", replies: [seeSecond, { text: "FINAL_ANSWER\nfirst" }], second: true,
			stdout: "second\n", starts: 2, reasons: ["stop", "stop"] },
		{ name: "memory-final", replies: [{ text: "FINAL_ANSWER\nok" }], none: true, stdout: "ok\n", reasons: ["stop"] },
		{ name: "memory-matched-read", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "memory-terminal-denial", replies: [seeSecond, { text: call }], hook: deny, none: true,
			reasons: ["toolUse", "error"], cause: "host_tool_batch_failed", result: "error", second: true },
	];
	for (const test of cases) {
		const box = makeSandbox(`mistral-settlement-${test.name}`);
		try {
			const nonce = randomBytes(12).toString("hex");
			writeFileSync(join(box.cwd, "notes.md"), nonce);
			const script = join(box.dir, "wire.json");
			writeFileSync(script, JSON.stringify(test.replies));
			const fake = writeFakeVibeAcp(box.dir, script, "exact");
			const args = [...LANE_ARGS, "--tools", "read"];
			if (test.none) args.push("--no-session");
			if (test.hook) {
				const extension = join(box.dir, "fixture-extension.mjs");
				writeFileSync(extension, test.hook);
				args.push("-e", extension);
			}
			args.push("Read notes.md.");
			if (test.second) args.push("Reply second.");
			const env = { ...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: fake.bin, VIBE_HOME: join(box.dir, "vibe-home") };
			const result = await runCli(args, { env, cwd: box.cwd, timeoutMs: CLI_TIMEOUT_MS });
			const observed = laneMessages(box.sessionDir);
			const pids = (path) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(Number) : [];
			const starts = pids(fake.startsLog);
			const prompts = pids(fake.promptLog);
			const assistants = observed.filter((message) => message.role === "assistant");
			const results = observed.filter((message) => message.role === "toolResult");
			const expectedReasons = test.reasons ?? ["error"];
			const terminal = assistants.at(-1);
			const reaped = starts.every((pid) => {
				if (pid <= 0) return false;
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					return error?.code === "ESRCH";
				}
			});
			checks.ok(`${test.name}: exact output and process result`, !result.timedOut
				&& result.code === (test.cause ? 1 : 0)
				&& result.stdout === (test.stdout ?? (!test.cause && test.result === "read" ? nonce + "\n" : "")),
				JSON.stringify({ code: result.code, stdout: result.stdout, stderr: result.stderr.slice(-400) }));
			checks.ok(`${test.name}: exactly one prompt per confirmed child`, starts.length === (test.starts ?? 1)
				&& JSON.stringify(starts) === JSON.stringify(prompts) && reaped, JSON.stringify({ starts, prompts, reaped }));
			if (test.none) {
				checks.ok(`${test.name}: no session transcript in sandbox store`, observed.length === 0,
					`found ${observed.length} session messages`);
			} else {
				const calls = assistants.flatMap((message) => message.content.filter((block) => block.type === "toolCall"));
				const resultsMatch = results.length === (test.result === undefined ? 0 : expectedReasons.filter((reason) => reason === "toolUse").length)
					&& calls.length === results.length && results.every((r) => calls.some((c) => c.id === r.toolCallId && c.name === r.toolName)
						&& (test.result === "error" ? r.isError === true : r.isError === false && JSON.stringify(r.content).includes(nonce)));
				checks.ok(`${test.name}: ordered committed history and matched results`,
					JSON.stringify(assistants.map((m) => m.stopReason)) === JSON.stringify(expectedReasons) && resultsMatch
					&& observed.filter((m) => m.role === "user").length === (test.second && !test.cause ? 2 : 1)
					&& (test.cause === undefined || (terminal?.errorMessage === failed(test.cause) && terminal?.failureSource === "local")),
					JSON.stringify({ roles: observed.map((m) => m.role), reasons: assistants.map((m) => m.stopReason), error: terminal?.errorMessage }));
			}
			saveEvidence(evidenceSlug, test.name, result, { starts, prompts, reaped, messages: observed });
		} finally {
			box.cleanup();
		}
	}
	checkRealAuthUnchanged(checks, guard);
	return checks.finish();
}

const argv = process.argv.slice(2);
if (argv[0] === "--self-test") {
	installCleanupHooks();
	const evidenceSlug = flagValue(argv, "--evidence");
	driveLaneTurn({ evidenceSlug })
		.then((lane) => driveMissingAgentTurn({ evidenceSlug }).then((missing) => lane && missing))
		.then((pass) => driveCredentialEchoTurn({ evidenceSlug }).then((echo) => pass && echo))
		.then((pass) => driveReplyRegressions({ evidenceSlug }).then((replies) => pass && replies))
		.then((pass) => driveHeadlessSettlement({ evidenceSlug }).then((settled) => pass && settled))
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
