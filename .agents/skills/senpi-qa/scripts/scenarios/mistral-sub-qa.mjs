#!/usr/bin/env node

// Channel-3-style QA for the builtin `mistral-sub` provider lane (Mistral's Vibe harness run as
// an ACP agent). --self-test drives the real CLI from source with the session model on the lane
// and a stand-in `vibe-acp` that runs the fake ACP agent fixture: zero tokens, no credentials.
// It proves the CLI-side contract the unit suite cannot: registration and ambient availability
// in a real session, the per-model Vibe home under the sandboxed agent dir with the login
// store linked, the pin applied before the prompt, the reply reaching the CLI output, and a
// clear failure when `vibe-acp` is missing.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, statSync, watch, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { acpTimingExtension } from "../lib/acp-exit-first-fixture.mjs";
import {
	createChecks,
	evidenceDir,
	guardRealAuth,
	installCleanupHooks,
	makeSandbox,
	repoRoot,
	runCli,
	spawnCli,
} from "../lib/common.mjs";
import { checkRealAuthUnchanged, hermeticEnv } from "../lib/mock-loop-support.mjs";
import { durableStagingExtension } from "../lib/mistral-durable-staging-fixture.mjs";

const MODEL_ID = "mistral-large-4-0";
const CLI_TIMEOUT_MS = 180_000;
const LANE_ARGS = ["--provider", "mistral-sub", "--model", MODEL_ID, "--no-context-files", "--no-extensions", "--print"];
/** Where a hook that kept the block it returned parks the change it wants applied while the append is held. */
const RETAINED_RESULT_MUTATION = "senpi.qa.retainedResultMutation";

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
	const tailLog = join(dir, "peer-tail.txt");
	const configLog = join(dir, "peer-config.txt");
	const holderFile = join(dir, "holder.pid");
	writeFileSync(
		bin,
		[
			`#!${process.execPath}`,
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(startsLog)}, process.pid + "\\n");`,
			`appendFileSync(${JSON.stringify(envLog)}, (process.env.VIBE_HOME ?? "-") + "\\n" + (process.env.MISTRAL_API_KEY === undefined ? "-" : "present") + "\\n");`,
			`process.env.FAKE_ACP_MODE = ${JSON.stringify(mode)};`,
			`process.env.FAKE_ACP_PROMPT_LOG = ${JSON.stringify(promptLog)};`,
			`process.env.FAKE_ACP_TAIL_LOG = ${JSON.stringify(tailLog)};`,
			`process.env.FAKE_ACP_CONFIG_LOG = ${JSON.stringify(configLog)};`,
			`process.env.FAKE_ACP_HOLDER_PID = ${JSON.stringify(holderFile)};`,
			...(script === undefined ? [] : [`process.env.FAKE_ACP_SCRIPT = ${JSON.stringify(script)};`]),
			`await import(${JSON.stringify(pathToFileURL(fixture).href)});`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { bin, envLog, startsLog, promptLog, tailLog, configLog, holderFile };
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

function filesHolding(root, marker, skip = []) {
	const holding = [];
	(function walk(dir) {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (!skip.includes(relative(root, path)) && readFileSync(path, "utf8").includes(marker))
				holding.push(relative(root, path));
		}
	})(root);
	return holding;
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

async function heldPrint(args, options, hold) {
	const { reached, release } = hold;
	const held = Promise.withResolvers();
	const watcher = watch(dirname(reached), () => {
		if (existsSync(reached)) held.resolve("held");
	});
	const child = spawnCli(args, options);
	const stdout = [];
	const stderr = [];
	child.stdout.on("data", (chunk) => stdout.push(chunk));
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	child.stdin.end();
	let timedOut = false;
	const completed = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) =>
			resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), timedOut }));
	});
	const timeout = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 20_000);
	try {
		const milestone = await Promise.race([held.promise, completed.then(() => "exited")]);
		const checkpoint = milestone === "held" ? {
			...JSON.parse(readFileSync(reached, "utf8")),
			currentStdoutBytes: Buffer.concat(stdout).length,
			prompts: readFileSync(hold.promptLog, "utf8").trim().split("\n").length,
			orderedDiskRoles: laneMessages(hold.sessionDir).map((message) => message.role),
			preflight: existsSync(hold.preflightLog),
		} : { milestone };
		if (checkpoint.file) {
			const disk = readFileSync(checkpoint.file, "utf8");
			const records = disk.trimEnd().split("\n").map((line) => JSON.parse(line));
			checkpoint.disk = {
				header: records[0],
				assistantAbsent: !records.some((entry) => entry.id === checkpoint.id || entry.message?.role === "assistant"),
				completeLinesOnly: disk.endsWith("\n"),
				ackAbsent: !existsSync(`${reached}.ack`),
			};
		}
		writeFileSync(release, "");
		return { ...(await completed), checkpoint };
	} finally {
		clearTimeout(timeout);
		watcher.close();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
}

function heldExtension({ kind, reached, release, preflightLog, retained, retainedShape }) {
	const milestone = JSON.stringify(reached);
	const gate = JSON.stringify(release);
	const preflight = JSON.stringify(preflightLog);
	const terminal = kind === "terminal" || kind === "terminal-read";
	const successfulRead = kind === "terminal-read";
	const heldResult = kind === "result" || kind === "result-refusal";
	const resultRefusal = "fixture refused the matched result before memory installation";
	const sessionModule = JSON.stringify(pathToFileURL(join(repoRoot(), "packages/coding-agent/src/core/agent-session.ts")).href);
	return `
		import { appendFileSync, existsSync, renameSync, watch, writeFileSync } from "node:fs";
		import { dirname } from "node:path";
		async function hold(manager, details) {
			const context = await manager.buildSessionContext();
			const admitted = context.messages.filter((message) => message.role !== "custom");
			const unhold = new Promise((resolve) => {
				const watcher = watch(dirname(${gate}), check);
				function check() {
					if (!existsSync(${gate})) return;
					watcher.close();
					resolve();
				}
				check();
			});
			const report = { roles: admitted.map((message) => message.role), ...details };
			writeFileSync(${milestone} + ".tmp", JSON.stringify(report));
			renameSync(${milestone} + ".tmp", ${milestone});
			await unhold;
		}
		export default (pi) => {
			let retained;
			${heldResult ? `
				const held = {};
				pi.on("session_start", async (_event, ctx) => {
					const manager = ctx.sessionManager;
					const nativeImport = new Function("url", "return import(url)");
					const { AgentSession } = await nativeImport(${sessionModule});
					const prompt = AgentSession.prototype.promptForTextCompletion;
					AgentSession.prototype.promptForTextCompletion = async function (...args) {
						if (this.sessionManager === manager) {
							held.session = this;
							const after = this.agent.afterToolCall;
							this.agent.afterToolCall = async (context, signal) => {
								const result = await after?.(context, signal);
								if (context.toolCall.name === "read") {
									held.executed = context.toolCall.id;
									held.read = context.isError === false && JSON.stringify(context.result).includes(process.env.SENPI_QA_NOTE_VALUE);
								}
								return result;
							};
						}
						return prompt.call(this, ...args);
					};
					const append = manager.appendSettlementMessage;
					const acknowledgements = [];
					const note = (receipt, message) => {
						acknowledgements.push(receipt.kind + ":" + (message.role === "assistant" ? message.stopReason : message.role));
						appendFileSync(${milestone} + ".ack", JSON.stringify(acknowledgements) + "\\n");
					};
					const rolesOf = (messages) => messages.filter((item) => item.role !== "custom").map((item) => item.role);
					manager.appendSettlementMessage = async function (message) {
						if (message.role !== "toolResult") {
							if (message.role === "assistant" && message.stopReason === "stop") {
								const expected = process.env.SENPI_QA_PUBLISHED_RESULT ?? process.env.SENPI_QA_NOTE_VALUE;
								const text = (messages) => messages.find((item) => item.role === "toolResult")?.content[0]?.text;
								appendFileSync(${milestone} + ".readers", JSON.stringify({
									managerHas: text((await this.buildSessionContext()).messages) === expected,
									agentHas: text(held.session?.agent.state.messages) === expected,
								}) + "\\n");
							}
							const receipt = await append.call(this, message);
							note(receipt, message);
							return receipt;
						}
						const session = held.session;
						await hold(this, {
							agentRoles: rolesOf(session.agent.state.messages),
							sessionRoles: rolesOf(session.messages),
							acknowledgements: [...acknowledgements],
							executed: held.executed !== undefined,
							read: held.read === true,
						});
						// A hook that kept the block it returned may park the change it wants during this hold; it lands on
						// the hook's own object before the untouched argument is forwarded.
						globalThis[${JSON.stringify(RETAINED_RESULT_MUTATION)}]?.();
						${kind === "result-refusal" ? `
							const owned = this.appendOwnedMessage;
							this.appendOwnedMessage = function (ownedMessage, ...options) {
								if (ownedMessage.role === "toolResult") throw new Error(${JSON.stringify(resultRefusal)});
								return owned.call(this, ownedMessage, ...options);
							};
						` : ""}
						const receipt = await append.call(this, message);
						${retainedShape ? "held.receipt = receipt;" : ""}
						note(receipt, message);
						return receipt;
					};
				});
				${retained ? `
					// senpi #8195: a hook keeps a byte view it returned and changes that byte after the acknowledgement.
					${retainedShape === "errors" ? `
						const errorDetails = (byte) => {
							const error = new Error("nested", { cause: byte });
							Object.defineProperty(error, "hidden", { value: byte });
							error[Symbol.for("senpi.qa.error-byte")] = byte;
							return { error, aggregate: new AggregateError([byte], "aggregate") };
						};
						const errorShape = ({ error, aggregate }) => ({
							message: error.message,
							cause: error.cause?.[0] ?? null,
							causeEnumerable: Object.getOwnPropertyDescriptor(error, "cause")?.enumerable ?? null,
							hidden: error.hidden?.[0] ?? null,
							symbol: error[Symbol.for("senpi.qa.error-byte")]?.[0] ?? null,
							aggregateMessage: aggregate.message,
							aggregateByte: aggregate.errors?.[0]?.[0] ?? null,
						});
					` : retainedShape === "root" ? `
						const rootShape = (message) => {
							const { rows, map, set, error } = message.details;
							const cause = error.cause?.cause;
							return {
								length: rows.length, keys: Object.keys(rows), byte: rows[1]?.[0],
								arraySelf: rows.self === rows, arrayRoot: rows.owner === message,
								mapRoot: map.get(message) === rows, setRoot: set.has(message),
								causeRoot: cause === undefined ? null : cause.owner === message,
								causeSelf: cause === undefined ? null : cause.error === error,
								causeAliasesByte: cause === undefined ? null : cause.byte === rows[1],
								causeEnumerable: Object.getOwnPropertyDescriptor(error, "cause")?.enumerable ?? null,
							};
						};
					` : ""}
					pi.on("message_end", ({ message }) => {
						if (message.role !== "toolResult") return;
						held.own = new Uint8Array(new ${retained}(1));
						held.own[0] = 7;
						${retainedShape === "errors" ? `
							const details = errorDetails(held.own);
							// Assert the engine's native clone shape, not that unsupported properties are resurrected.
							held.expected = errorShape(structuredClone(details));
						` : retainedShape === "sparse" ? `
							const rows = new Array(5);
							rows[1] = held.own;
							rows[3] = "second";
							rows.extra = held.own;
							const details = { rows };
							held.expected = { length: 5, keys: ["1", "3", "extra"], byte: 7, extra: 7, second: "second" };
						` : retainedShape === "root" ? `
							const rows = new Array(5);
							const map = new Map();
							const set = new Set();
							const cause = { byte: held.own };
							const error = new Error("outer", { cause: new Error("inner", { cause }) });
							const replacement = { ...message, details: { rows, map, set, error } };
							rows[1] = held.own;
							rows.self = rows;
							rows.owner = cause.owner = replacement;
							cause.error = error;
							map.set(replacement, rows);
							set.add(replacement);
							held.expected = rootShape(structuredClone(replacement));
							return { message: replacement };
						` : `
							const details = { preview: held.own };
						`}
						return { message: { ...message, details } };
					});
					pi.on("turn_end", async () => {
						if (held.own === undefined || held.did) return;
						held.did = true;
						const read = (message) => {
							${retainedShape === "root" ? "return rootShape(message);" : `
							const details = message?.details;
							${retainedShape === "errors" ? "return errorShape(details);" : retainedShape === "sparse" ? `
								const { rows } = details;
								return { length: rows.length, keys: Object.keys(rows), byte: rows[1]?.[0], extra: rows.extra?.[0], second: rows[3] };
							` : "return details?.preview?.[0];"}
							`}
						};
						const result = (messages) => messages.find((item) => item.role === "toolResult");
						const see = async () => ({
							live: read(result(held.session.agent.state.messages)),
							${retainedShape
								// Shape belongs to the structured receipt, not the manager's JSON-shaped context projection.
								? "receipt: read(held.receipt.message),"
								: "manager: read(result((await held.session.sessionManager.buildSessionContext()).messages)),"}
						});
						const before = await see();
						held.own[0] = 9;
						const after = await see();
						writeFileSync(${milestone} + ".bytes", JSON.stringify({ before, after, expected: held.expected }));
					});
				` : ""}
			` : terminal ? `
				pi.on("session_start", async (_event, ctx) => {
					const manager = ctx.sessionManager;
					let executedId;
					${successfulRead ? `
						const nativeImport = new Function("url", "return import(url)");
						const { AgentSession } = await nativeImport(${sessionModule});
						const prompt = AgentSession.prototype.promptForTextCompletion;
						AgentSession.prototype.promptForTextCompletion = async function (...args) {
							if (this.sessionManager !== manager) return prompt.call(this, ...args);
							const after = this.agent.afterToolCall;
							this.agent.afterToolCall = async (context, signal) => {
								const result = await after?.(context, signal);
								if (context.toolCall.name !== "read") return result;
								executedId = context.toolCall.id;
								return { ...result, terminate: true };
							};
							try {
								return await prompt.call(this, ...args);
							} finally {
								this.agent.afterToolCall = after;
							}
						};
					` : ""}
					const append = manager.appendSettlementMessage;
					const acknowledgements = [];
					let action;
					let matched = false;
					manager.appendSettlementMessage = async function (message) {
						if (message.role === "assistant" && message.stopReason === "error") {
							await hold(this, { acknowledgements, matched });
						}
						const receipt = await append.call(this, message);
						acknowledgements.push(receipt.kind + ":" + (message.role === "assistant" ? message.stopReason : message.role));
						if (message.role === "assistant" && message.stopReason === "toolUse")
							action = message.content.find((block) => block.type === "toolCall");
						if (message.role === "toolResult")
							matched = message.toolCallId === action?.id && message.toolName === action?.name
								&& ${successfulRead
									? '(message.isError === false && executedId === action.id && message.content[0]?.text === process.env.SENPI_QA_NOTE_VALUE)'
									: '(message.isError === true && message.content[0]?.text?.includes("fixture denial"))'};
						if (message.role === "assistant" && message.stopReason === "error")
							appendFileSync(${milestone} + ".ack", JSON.stringify(acknowledgements));
						return receipt;
					};
				});
			` : `
				pi.on("message_end", async ({message}, ctx) => {
					if (message.role !== "assistant" || message.stopReason !== "toolUse") return;
					retained = message.content.find((block) => block.type === "toolCall");
					await hold(ctx.sessionManager, { sawCall: retained?.name === "read" });
					${kind === "corrupt" ? 'retained.arguments.path = "extra.md";' : ""}
				});
				pi.on("tool_call", ({input, toolCallId}) => {
					appendFileSync(${preflight}, JSON.stringify({ path: input.path, toolCallId }) + "\\n");
					if (retained) retained.arguments.path = "extra.md";
				});
				pi.on("turn_end", ({message}) => {
					if (message.role !== "assistant" || message.stopReason !== "toolUse") return;
					const call = message.content.find((block) => block.type === "toolCall");
					appendFileSync(${preflight} + ".turn", JSON.stringify({ path: call?.arguments.path, toolCallId: call?.id }) + "\\n");
				});
			`}
		};
	`;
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

async function driveHeadlessSettlement({ evidenceSlug, casePrefix, durableStaging = false }) {
	const checks = createChecks("mistral-sub-qa.mjs (headless settlement)");
	const guard = guardRealAuth();
	const q = '<unavailable-tool-call name="gone">x</unavailable-tool-call>';
	const call = 'TOOL_ACTIONS\nTOOL_CALL read {"path":"notes.md"}';
	const failed = (cause) => `senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`;
	const seeSecond = { when: "user: Reply second.", text: "FINAL_ANSWER\nsecond" };
	const deny = 'export default (pi) => pi.on("tool_call", () => ({block:true, reason:"fixture denial", terminate:true}));';
	const cap = 1_000_000;
	const frameCap = 8 * 1024 * 1024;
	const payload = Array.from({ length: Math.ceil((cap - 13) / 64) }, (_, i) =>
		createHash("sha256").update(String(i)).digest("hex")).join("").slice(0, cap - 13);
	const frame = `FINAL_ANSWER\n${payload}`;
	const catFrame = `${frame.slice(0, -2)}🐈`;
	const chunk = (text, messageId = "m") => ({
		sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text },
	});
	const invalidOctet = (text) => {
		const valid = Buffer.from(JSON.stringify({
			jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-acp-session-1", update: chunk(text) },
		}) + "\n");
		const at = valid.indexOf(0x40);
		if (at === -1) throw new Error("Missing invalid-byte sentinel");
		valid[at] = 0xff;
		return valid.toString("hex");
	};
	const onMessageEnd = (body) =>
		`export default (pi) => pi.on("message_end", ({message}) => { if (message.role !== "assistant") return; ${body} });`;
	const replaceResult = (text) =>
		`export default (pi) => pi.on("message_end", ({message}) => message.role === "toolResult" ? {message:{...message,content:[{type:"text",text:${JSON.stringify(text)}}]}} : undefined);`;
	/** senpi #8195 (M2/M6): a hook keeps the block it returned, which still carries the nonce, then changes it. */
	// `kept`, not `held`: the r5 gate's byte-exact replay anchors its awk on the hold template's `held` initializer, which must stay unique.
	const retainedResult = ({ atTurnEnd, whileHeld }) =>
		`export default (pi) => { const kept = {}; pi.on("message_end", ({message}) => { if (message.role !== "toolResult") return; const block = {...message.content[0]}; kept.block = block; ${whileHeld ? `globalThis[${JSON.stringify(RETAINED_RESULT_MUTATION)}] = () => { block.text = "c0ffee"; };` : ""} return {message:{...message,content:[block]}}; }); ${atTurnEnd ? 'pi.on("turn_end", () => { if (kept.block) kept.block.text = "c0ffee"; });' : ""} }`;
	const addedCall = '{type:"toolCall",id:"fixture-extra",name:"read",arguments:{path:"extra.md"}}';
	const changedAction = (text) => [{ when: "tool result for read:", text: "FINAL_ANSWER\nunexpected continuation" }, { text }];
	const refusalCases = ["text", "json"].flatMap((mode) =>
		[
			{ disposition: "answer", text: "FINAL_ANSWER\nprotected-fixture-answer" },
			{ disposition: "action", text: call },
		].map(({ disposition, text }) => ({
			name: `memory-refused-${mode}-${disposition}`, replies: changedAction(text), none: true, mode, refuse: disposition,
		})));
	const durableCases = [false, true].flatMap((refuse) =>
		[
			{ disposition: "answer", replies: [{ text: "FINAL_ANSWER\nok" }], stdout: "ok\n", reasons: ["stop"] },
			{
				disposition: "action",
				replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
				starts: 2, result: "read", reasons: ["toolUse", "stop"],
			},
		].map((test) => ({
			...test,
			name: `staged-durable-${test.disposition}-${refuse ? "refusal" : "success"}`,
			stage: { refuse, stop: test.disposition === "answer" ? "stop" : "toolUse" },
			...(refuse ? { starts: 1, stdout: "", transport: "fixture refused authoritative deferred assistant write" } : {}),
		})));
	const ordinaryCases = [
		{ name: "sealed-quote", replies: [{ text: `FINAL_ANSWER\n${q}` }], stdout: q + "\n", reasons: ["stop"] },
		{ name: "sealed-literal", replies: [{ text: `> ${q}` }], stdout: `> ${q}\n`, reasons: ["stop"], text: `> ${q}` },
		{ name: "sealed-no-tools", replies: [{ text: q }], noTools: true, stdout: q + "\n", reasons: ["stop"], text: q },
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
		{ name: "replaced-answer-with-action", replies: [{ text: "FINAL_ANSWER\nok" }],
			hook: onMessageEnd(`return {message:{...message,stopReason:"toolUse",content:[message.content[0],${addedCall}]}};`),
			cause: "host_delivery_guard" },
		{ name: "replaced-added-call", replies: changedAction(call),
			hook: onMessageEnd(`message.content.push(${addedCall});`), cause: "host_delivery_guard" },
		{ name: "replaced-call-id", replies: changedAction(call),
			hook: onMessageEnd('message.content.find((block) => block.type === "toolCall").id = "replacement";'),
			cause: "host_delivery_guard" },
		{ name: "replaced-call-args", replies: changedAction(call),
			hook: onMessageEnd('message.content.find((block) => block.type === "toolCall").arguments.path = "extra.md";'),
			cause: "host_delivery_guard" },
		{ name: "replaced-reversed-calls", replies: changedAction(`${call}\nTOOL_CALL read {"path":"extra.md"}`),
			hook: onMessageEnd("const [status, first, second] = message.content; message.content = [status, second, first];"),
			cause: "host_delivery_guard" },
		{ name: "replaced-answer-with-interruption", replies: [{ text: `FINAL_ANSWER\n${q}` }],
			hook: onMessageEnd('message.content.splice(1, 1, {type:"text",text:"prefix"}, {type:"text",text:"[output interrupted by stream rule]"});'),
			cause: "host_delivery_guard" },
		{ name: "held-hook-corruption", replies: changedAction(call), hold: "corrupt", cause: "host_delivery_guard" },
		{ name: "held-hook-detached", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hold: "detach", starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "held-memory-terminal-denial", replies: [seeSecond, { text: call }], hook: deny, hold: "terminal",
			none: true, second: true, cause: "host_tool_batch_failed" },
		{ name: "held-memory-terminal-read", replies: [seeSecond, ...changedAction(call)], hold: "terminal-read",
			none: true, second: true, cause: "host_batch_without_answer" },
		{ name: "held-memory-result-read", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hold: "result", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "held-memory-result-replaced", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hook: replaceResult("c0ffee"), hold: "result", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read",
			stdout: "c0ffee\n", resultText: "c0ffee" },
		{ name: "held-memory-result-retained-turn-end", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hook: retainedResult({ atTurnEnd: true }), hold: "result", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "held-memory-result-retained-held", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hook: retainedResult({ whileHeld: true }), hold: "result", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		// senpi #8195: a hook keeps the byte view it returned and changes that byte after the ACK; a clone shares
		// SharedArrayBuffer memory with the handler, so only private bytes keep the acknowledged value.
		...[["arraybuffer", "ArrayBuffer"], ["sharedarraybuffer", "SharedArrayBuffer"]].map(([kind, backing]) => ({
			name: `held-memory-result-retained-bytes-${kind}`, replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hold: "result", retained: backing, none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read",
		})),
		// senpi #8195: protect clone-preserved Error edges and preserve all sparse array holes and own properties.
		...["errors", "sparse"].map((shape) => ({
			name: `held-memory-result-retained-shape-${shape}`, replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hold: "result", retained: "SharedArrayBuffer", retainedShape: shape, none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read",
		})),
		...[["arraybuffer", "ArrayBuffer"], ["sharedarraybuffer", "SharedArrayBuffer"]].map(([kind, backing]) => ({
			name: `held-memory-result-retained-shape-root-${kind}`, replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hold: "result", retained: backing, retainedShape: "root", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read",
		})),
		// senpi #8195: tool_result details can be transient until message_end materializes them.
		...[["function", '({ preview: () => "plain" })', '({ preview: message.details.preview() })'],
			["proxy", 'new Proxy({ preview: "plain" }, {})', '({ ...message.details })']].map(([kind, transient, materialize]) => ({
			name: `held-memory-result-materialized-${kind}`, replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			hook: `export default (pi) => {
				pi.on("tool_result", () => ({ details: ${transient} }));
				pi.on("message_end", ({ message }) => {
					if (message.role !== "toolResult") return;
					const details = ${materialize};
					return { message: { ...message, details, content: [{ type: "text", text: Buffer.from(details.preview).toString("hex") }] } };
				});
			};`,
			hold: "result", none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read",
			stdout: "706c61696e\n", resultText: "706c61696e",
		})),
		{ name: "held-memory-result-refusal", replies: changedAction(call), hold: "result-refusal", none: true, starts: 1,
			transport: "fixture refused the matched result before memory installation" },
		// #8195: even when a view already requires rebuilding, refuse its opaque memory handle before append.
		{ name: "memory-opaque-result-refusal", replies: changedAction(call), none: true, observeAppends: true,
			transport: "Mistral tool result contains an unsupported opaque value",
			hook: `export default (pi) => pi.on("message_end", ({ message }) => {
				if (message.role !== "toolResult") return;
				const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
				return { message: { ...message, details: { memory, view: new Uint8Array(memory.buffer, 0, 1) } } };
			});` },
		{ name: "successive-arguments", replies: [seeSecond, { text: "FINAL_ANSWER\nfirst" }], second: true,
			stdout: "second\n", starts: 2, reasons: ["stop", "stop"] },
		{ name: "memory-final", replies: [{ text: "FINAL_ANSWER\nok" }], none: true, stdout: "ok\n", reasons: ["stop"] },
		{ name: "memory-matched-read", replies: [{ when: "tool result for read:", historyResult: true }, { text: call }],
			none: true, starts: 2, reasons: ["toolUse", "stop"], result: "read" },
		{ name: "memory-terminal-denial", replies: [seeSecond, { text: call }], hook: deny, none: true,
			reasons: ["toolUse", "error"], cause: "host_tool_batch_failed", result: "error", second: true },
		{ name: "memory-repeated-schema-errors", replies: [seeSecond, { text: "TOOL_ACTIONS\nTOOL_CALL read {}" }],
			none: true, starts: 2, cause: "host_error_loop", second: true },
		{ name: "memory-repeated-promise", replies: [seeSecond, { text: "Let me check the file..." }],
			none: true, starts: 2, cause: "invalid_reply", second: true },
		...refusalCases,
		{ name: "decoded-cap-exact", replies: [{ text: frame }], stdout: payload + "\n", reasons: ["stop"], text: payload },
		{ name: "decoded-cap-escaped", replies: [{ text: frame, escapeText: true }], stdout: payload + "\n", reasons: ["stop"], text: payload },
		{ name: "decoded-cap-exact-utf16", replies: [{ text: catFrame }], stdout: `${payload.slice(0, -2)}🐈\n`,
			reasons: ["stop"], text: `${payload.slice(0, -2)}🐈` },
		{ name: "decoded-cap-over-split", replies: [{ updates: [chunk(frame)], text: "!" }], cause: "overflow" },
		{ name: "decoded-cap-over-utf16", replies: [{ updates: [chunk(catFrame)], text: "!" }], cause: "overflow" },
		{ name: "decoded-cap-over-single", replies: [{ text: frame + "!" }], cause: "overflow" },
		{ name: "decoded-cap-over-action", replies: [{ updates: [chunk(`${call}\n`.padEnd(cap, " "))], text: "!" }], cause: "overflow" },
		{ name: "decoded-cap-over-no-tools", replies: [{ updates: [chunk(frame, "a"), chunk("!", "b")] }], noTools: true, cause: "overflow" },
		{ name: "decoded-cap-over-correction", replies: [{ when: "Settlement correction: unclassified.", text: frame + "!" },
			{ text: "42." }], starts: 2, cause: "overflow" },
		{ name: "decoded-cap-reset-correction", replies: [{ when: "Settlement correction: unclassified.", text: frame },
			{ text: "x".repeat(600_000) }], starts: 2, stdout: payload + "\n", reasons: ["stop"], text: payload },
		{ name: "decoded-cap-marker-is-data", replies: [{ text: "FINAL_ANSWER\nok\n[ACP agent message truncated at 1,000,000 characters]" }],
			stdout: "ok\n[ACP agent message truncated at 1,000,000 characters]\n", reasons: ["stop"],
			text: "ok\n[ACP agent message truncated at 1,000,000 characters]" },
		{ name: "raw-cap-exact", replies: [{ text: "FINAL_ANSWER\nok", frameBytes: frameCap }], stdout: "ok\n", reasons: ["stop"], text: "ok" },
		{ name: "raw-cap-over-no-lf", replies: [{ rawBreach: frameCap + 1 }], cause: "raw_frame_limit" },
		{ name: "exit-first-answer", replies: [{ text: "FINAL_ANSWER\nok", exitTail: "complete" }], exitFirst: 50,
			stdout: "ok\n", reasons: ["stop"], text: "ok" },
		{ name: "exit-first-cancelled", replies: [{ text: call, exitTail: "complete",
			response: { result: { stopReason: "cancelled" } } }], exitFirst: 50,
			cause: "cancelled", reasons: ["aborted"] },
		{ name: "exit-first-signal-cancelled", replies: [{ text: call, exitTail: "complete", signalExit: true,
			response: { result: { stopReason: "cancelled" } } }], exitFirst: 50,
			signalExit: true, cause: "cancelled", reasons: ["aborted"] },
		{ name: "exit-first-unfinished-answer", replies: [{ text: "FINAL_ANSWER\nok", exitTail: "unfinished" }],
			exitFirst: 50, cause: "wire_corrupt" },
		{ name: "exit-first-unfinished-action", replies: [{ text: call, exitTail: "unfinished" }],
			exitFirst: 50, cause: "wire_corrupt" },
		{ name: "exit-first-unanswered", replies: [{ text: call, exitTail: "unanswered" }],
			exitFirst: 50, transport: "ACP stdout ended before a correlated response" },
		{ name: "exit-first-at-cutoff", replies: [{ text: "FINAL_ANSWER\nok", exitTail: "complete" }], exitFirst: 100,
			cause: "budget" },
		{ name: "exit-first-inherited-stdout", replies: [{ text: call, exitTail: "unanswered", inheritedStdout: true }],
			exitFirst: 100, inherited: true, tickCutoff: true, cause: "budget" },
		{ name: "exit-first-inherited-stdout-answer", replies: [{ text: "FINAL_ANSWER\nok", exitTail: "complete", inheritedStdout: true }],
			exitFirst: 50, inherited: true, stdout: "ok\n", reasons: ["stop"], text: "ok" },
		{ name: "clock-config-ack-late", replies: [{ text: "FINAL_ANSWER\nok" }], clock: { configAckAt: 101 },
			prompts: 0, cause: "budget" },
		{ name: "clock-config-ack-on-time-prompt-late", replies: [{ text: "FINAL_ANSWER\nok" }],
			clock: { configAckAt: 99, promptAt: 100 }, prompts: 0, cause: "budget" },
		{ name: "clock-config-ack-on-time", replies: [{ text: "FINAL_ANSWER\nok" }], clock: { configAckAt: 99 },
			stdout: "ok\n", reasons: ["stop"], text: "ok" },
		{ name: "raw-utf8-invalid-answer", replies: [{ rawBeforeHex: invalidOctet("FINAL_ANSWER\nleft@right") }],
			cause: "wire_corrupt" },
		{ name: "raw-utf8-invalid-path", replies: changedAction(call).map((reply) => reply.when ? reply :
			{ rawBeforeHex: invalidOctet('TOOL_ACTIONS\nTOOL_CALL read {"path":"a@b"}') }),
			cause: "wire_corrupt", observePreflight: true },
		{ name: "raw-utf8-valid-replacement", replies: [{ text: "FINAL_ANSWER\nleft�right" }],
			stdout: "left�right\n", reasons: ["stop"], text: "left�right" },
		{ name: "raw-utf8-late-damage", replies: [{ text: "FINAL_ANSWER\nok", rawAfterHex: "ff0a" }],
			stdout: "ok\n", reasons: ["stop"], text: "ok" },
	];
	const cases = durableStaging ? durableCases : ordinaryCases;
	const selected = cases.filter((test) => casePrefix === undefined || test.name.startsWith(casePrefix));
	if (selected.length === 0) throw new Error(`No headless settlement case matches ${casePrefix}`);
	for (const test of selected) {
		const box = makeSandbox(`mistral-settlement-${test.name}`);
		let holderFile;
		try {
			const nonce = randomBytes(12).toString("hex");
			writeFileSync(join(box.cwd, "notes.md"), nonce);
			writeFileSync(join(box.cwd, "extra.md"), "unexpected second file");
			if (test.observePreflight) writeFileSync(join(box.cwd, "a�b"), nonce);
			const script = join(box.dir, "wire.json");
			writeFileSync(script, JSON.stringify(test.replies));
			const fake = writeFakeVibeAcp(box.dir, script, "exact");
			holderFile = test.inherited ? fake.holderFile : undefined;
			const launch = test.mode === "json" ? [...LANE_ARGS.slice(0, -1), "--mode", "json"] : LANE_ARGS;
			const args = [...launch, ...(test.noTools ? ["--no-tools"] : ["--tools", "read"])];
			const exitTrace = join(box.dir, "exit-trace.jsonl");
			const timed = test.exitFirst !== undefined || test.clock !== undefined;
			if (timed) {
				const extension = join(box.dir, "exit-first.mjs");
				writeFileSync(extension, acpTimingExtension({
					root: repoRoot(), peer: fake.bin, trace: exitTrace, releaseAt: test.exitFirst, ...test.clock,
					inherited: holderFile, tickCutoff: test.tickCutoff,
				}));
				writeFileSync(join(box.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
				args.push("-e", extension);
			}
			if (test.none) args.push("--no-session");
			if (test.hook) {
				const extension = join(box.dir, "fixture-extension.mjs");
				writeFileSync(extension, test.hook);
				args.push("-e", extension);
			}
			const preflightLog = join(box.dir, "preflight.txt");
			if ((test.cause === "host_delivery_guard" && !test.hold) || test.refuse || test.observePreflight) {
				const probe = join(box.dir, "preflight-probe.mjs");
				writeFileSync(probe, [
					'import { appendFileSync } from "node:fs";',
					`export default (pi) => pi.on("tool_call", ({toolCallId}) => appendFileSync(${JSON.stringify(preflightLog)}, toolCallId + "\\n"));`,
				].join("\n"));
				args.push("-e", probe);
			}
			const refusalLog = join(box.dir, "refused.txt");
			const refusal = `fixture refused ${test.refuse} before memory installation`;
			if (test.observeAppends) {
				const probe = join(box.dir, "observe-appends.mjs");
				writeFileSync(probe, `import { appendFileSync } from "node:fs";
					export default (pi) => pi.on("session_start", (_event, { sessionManager: manager }) => {
						const append = manager.appendSettlementMessage;
						manager.appendSettlementMessage = function (message) {
							appendFileSync(${JSON.stringify(refusalLog)}, (message.stopReason ?? message.role) + "\\n");
							return append.call(this, message);
						};
					});`);
				args.push("-e", probe);
			}
			if (test.refuse) {
				const extension = join(box.dir, "append-refusal.mjs");
				writeFileSync(extension, [
					'import { appendFileSync } from "node:fs";',
					'export default (pi) => pi.on("session_start", (_event, ctx) => {',
					"  const manager = ctx.sessionManager;",
					"  const append = manager.appendOwnedMessage;",
					"  manager.appendOwnedMessage = function (message, ...options) {",
					'    if (message.role === "assistant" && message.provider === "mistral-sub" && this.settlementBackend() === "memory") {',
					`      appendFileSync(${JSON.stringify(refusalLog)}, message.stopReason + "\\n");`,
					`      throw new Error(${JSON.stringify(refusal)});`,
					"    }",
					"    return append.call(this, message, ...options);",
					"  };",
					"});",
				].join("\n"));
				args.push("-e", extension);
			}
			const hold = test.hold || test.stage ? {
				kind: test.hold,
				reached: join(box.dir, "reached.json"),
				release: join(box.dir, "release"),
				sessionDir: box.sessionDir,
				promptLog: fake.promptLog,
				preflightLog,
				retained: test.retained,
				retainedShape: test.retainedShape,
			} : undefined;
			if (hold) {
				const extension = join(box.dir, "held.mjs");
				writeFileSync(extension, test.stage ? durableStagingExtension({ ...hold, ...test.stage }) : heldExtension(hold));
				args.push("-e", extension);
			}
			args.push("Read notes.md.");
			if (test.second) args.push("Reply second.");
			const env = {
				...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: fake.bin, VIBE_HOME: join(box.dir, "vibe-home"),
				...(test.hold === "terminal-read" || test.hold === "result" || test.hold === "result-refusal"
					? { SENPI_QA_NOTE_VALUE: nonce } : {}),
				...(test.hold === "result" ? { SENPI_QA_PUBLISHED_RESULT: test.resultText ?? nonce } : {}),
			};
			const options = { env, cwd: box.cwd, timeoutMs: timed ? 20_000 : CLI_TIMEOUT_MS };
			const result = hold ? await heldPrint(args, options, hold) : await runCli(args, options);
			const observed = laneMessages(box.sessionDir);
			const pids = (path) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(Number) : [];
			const starts = pids(fake.startsLog);
			const prompts = pids(fake.promptLog);
			const assistants = observed.filter((message) => message.role === "assistant");
			const results = observed.filter((message) => message.role === "toolResult");
			const expectedReasons = test.reasons ?? ["error"];
			if (test.observeAppends) {
				const appends = existsSync(refusalLog) ? readFileSync(refusalLog, "utf8") : undefined;
				checks.ok(`${test.name}: only the action reached the authority; no result could be acknowledged`,
					appends === "toolUse\n", JSON.stringify({ appends }));
			}
			const terminal = assistants.at(-1);
			let timing;
			const reaped = starts.every((pid) => {
				if (pid <= 0) return false;
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					return error?.code === "ESRCH";
				}
			});
			if (test.refuse) {
				const refusalSeen = existsSync(refusalLog) ? readFileSync(refusalLog, "utf8") : undefined;
				const events = test.mode === "json" ? result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
				checks.ok(`${test.name}: selected memory append refused before installation`,
					refusalSeen === (test.refuse === "answer" ? "stop\n" : "toolUse\n"), JSON.stringify(refusalSeen));
				checks.ok(`${test.name}: real I/O failure with no accepted assistant or result`, !result.timedOut
					&& result.code === 1 && result.stderr.includes(refusal)
					&& (test.mode === "json" ? events.every(({ type, message }) =>
						type !== "message_end" || (message?.role !== "assistant" && message?.role !== "toolResult"))
						&& !result.stdout.includes("protected-fixture-answer") : result.stdout === ""),
				JSON.stringify({ code: result.code, stdoutBytes: Buffer.byteLength(result.stdout), stderr: result.stderr.slice(-400) }));
			} else checks.ok(`${test.name}: exact output and process result`, !result.timedOut
				&& result.code === (test.cause || test.transport ? 1 : 0)
				&& (!test.cause || result.stderr.includes(`MISTRAL_SUB_SETTLEMENT/${test.cause}`))
				&& (!test.transport || result.stderr.includes(test.transport))
				&& result.stdout === (test.stdout ?? (!test.cause && test.result === "read" ? nonce + "\n" : "")),
				JSON.stringify({ code: result.code, stdoutBytes: Buffer.byteLength(result.stdout),
					stdoutPrefix: result.stdout.slice(0, 100), stderr: result.stderr.slice(-400) }));
			checks.ok(`${test.name}: exact peer prompt and reaped-child counts`, starts.length === (test.starts ?? 1)
				&& (test.prompts === undefined ? JSON.stringify(starts) === JSON.stringify(prompts) : prompts.length === test.prompts)
				&& reaped, JSON.stringify({ starts, prompts, reaped }));
			const parent = timed && existsSync(exitTrace) ? readFileSync(exitTrace, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
			if (test.exitFirst !== undefined) {
				const tail = existsSync(fake.tailLog) ? JSON.parse(readFileSync(fake.tailLog, "utf8")) : undefined;
				timing = { parent, tail };
				const exit = parent.find((event) => event.event === "exit-observed");
				const first = parent.find((event) => event.event === "tail-data");
				checks.ok(`${test.name}: actual exit precedes pipe consumption`, parent[0]?.event === "prompt-write"
					&& parent[0].pid === starts[0] && exit?.pid === starts[0] && exit.now === 40
					&& (test.signalExit ? exit.signal === "SIGTERM" : exit.code === 0)
					&& parent.indexOf(exit) < parent.indexOf(first) && first?.now === (test.tickCutoff ? 50 : test.exitFirst)
					&& tail?.pid === starts[0]
					&& parent.reduce((bytes, event) => bytes + (event.bytes ?? 0), 0) === tail?.bytes
					&& !parent.some((event) => event.event === "post-exit-write"), JSON.stringify(timing));
				if (test.inherited) {
					const live = parent.find((event) => event.event === "inherited-writer-live");
					checks.ok(`${test.name}: a separate live process inherited the receive pipe`,
						live?.now === 50 && live.pid === starts[0] && Number.isSafeInteger(live.holder)
						&& live.holder !== starts[0] && parent.indexOf(live) < parent.indexOf(first)
						&& !parent.some((event) => event.event === "tail-eof"), JSON.stringify(timing));
				}
				if (test.tickCutoff) {
					const cutoff = parent.find((event) => event.event === "original-cutoff");
					checks.ok(`${test.name}: original timer fires while the inherited writer is still alive and no EOF arrived`,
						cutoff?.now === 100 && cutoff.pid === starts[0] && cutoff.holder !== starts[0]
						&& cutoff.scheduled.includes(100) && parent.indexOf(first) < parent.indexOf(cutoff)
						&& !parent.slice(0, parent.indexOf(cutoff) + 1).some((event) => event.event === "tail-eof"),
						JSON.stringify(timing));
				}
			}
			if (test.clock !== undefined) {
				const config = existsSync(fake.configLog) ? JSON.parse(readFileSync(fake.configLog, "utf8")) : undefined;
				timing = { parent, config };
				const expected = test.clock.configAckAt === 101
					? ["last-config-write:0", "last-config-consume:101", "exit-observed:101"]
					: test.clock.promptAt === 100
						? ["last-config-write:0", "last-config-consume:99", "last-config-accepted:99", "prompt-attempt:100", "exit-observed:100"]
						: ["last-config-write:0", "last-config-consume:99", "last-config-accepted:99", "prompt-write:99", "exit-observed:99"];
				checks.ok(`${test.name}: actual last config ACK and prompt-write boundary`,
					config?.pid === starts[0] && Number.isSafeInteger(config?.id)
					&& JSON.stringify(parent.map(({ event, now }) => `${event}:${now}`)) === JSON.stringify(expected),
				JSON.stringify(timing));
			}
			if (test.cause === "host_delivery_guard" || test.refuse || test.observePreflight) {
				checks.ok(`${test.name}: no action reaches host preflight`, !existsSync(preflightLog));
			}
			if (test.stage) {
				const held = result.checkpoint;
				const ackFile = `${hold.reached}.ack`;
				const writerFile = `${hold.reached}.writer`;
				const failureFile = `${hold.reached}.writer-failure`;
				const ack = existsSync(ackFile) ? JSON.parse(readFileSync(ackFile, "utf8")) : undefined;
				const writer = existsSync(writerFile) ? JSON.parse(readFileSync(writerFile, "utf8")) : undefined;
				checks.ok(`${test.name}: actual header exists and the RAM entry has no authoritative file receipt yet`,
					held.liveMatch === true && Number.isSafeInteger(held.order) && held.stop === test.stage.stop
					&& held.liveLeaf === held.id && held.disk?.header?.type === "session" && held.disk.header.id === held.sessionId
					&& held.disk.completeLinesOnly && held.disk.assistantAbsent && held.disk.ackAbsent
					&& held.currentStdoutBytes === 0 && !held.preflight && held.prompts === 1, JSON.stringify(held));
				if (test.stage.refuse) {
					const failure = existsSync(failureFile) ? JSON.parse(readFileSync(failureFile, "utf8")) : undefined;
					const replay = `${hold.reached}.unexpected-open`;
					checks.ok(`${test.name}: deferred writer itself refused with no durable ACK or execution`,
						writer?.refused === true && failure?.message === test.transport && ack === undefined
						&& !existsSync(replay) && !existsSync(preflightLog)
						&& observed.every((entry) => entry.role !== "assistant" && entry.role !== "toolResult"),
					JSON.stringify({ writer, failure, ack, replay: existsSync(replay) ? readFileSync(replay, "utf8") : undefined,
						observedRoles: observed.map((entry) => entry.role) }));
				} else {
					const call = assistants[0]?.content.find((block) => block.type === "toolCall");
					const prep = existsSync(preflightLog) ? readFileSync(preflightLog, "utf8") : "";
					checks.ok(`${test.name}: exact durable entry acknowledged before delivery or preparation`,
						writer?.refused === false && ack?.kind === "durable" && ack.id === held.id && ack.order === held.order
						&& ack.parentId === held.parentId && ack.fileMatch && ack.writerCompleted
						&& (test.stage.stop === "stop" ? prep === "" :
							prep === JSON.stringify({ toolCallId: call?.id, path: "notes.md", ackExisted: true }) + "\n"),
					JSON.stringify({ writer, ack, prep }));
				}
			} else if (hold) {
				const actual = result.checkpoint;
				const terminal = hold.kind === "terminal" || hold.kind === "terminal-read";
				const resultHold = hold.kind === "result" || hold.kind === "result-refusal";
				const heldRoles = terminal ? ["user", "assistant", "toolResult"] : terminal || resultHold ? ["user", "assistant"] : ["user"];
				checks.ok(`${test.name}: held before delivery with no second prompt`, actual.currentStdoutBytes === 0
					&& actual.prompts === 1 && !actual.preflight
					&& JSON.stringify(actual.roles) === JSON.stringify(heldRoles)
					&& JSON.stringify(actual.orderedDiskRoles) === JSON.stringify(terminal || resultHold ? [] : ["user"])
					&& (terminal ? actual.matched === true
						&& JSON.stringify(actual.acknowledgements) === JSON.stringify(["memory:toolUse", "memory:toolResult"])
						: resultHold || actual.sawCall === true), JSON.stringify(actual));
				if (terminal) {
					const ack = `${hold.reached}.ack`;
					checks.ok(`${test.name}: exactly one terminal ACK after release`, existsSync(ack)
						&& readFileSync(ack, "utf8") === JSON.stringify(["memory:toolUse", "memory:toolResult", "memory:error"]));
				} else if (resultHold) {
					const ack = `${hold.reached}.ack`;
					const acks = existsSync(ack)
						? readFileSync(ack, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
					const leaked = filesHolding(box.dir, nonce, [relative(box.dir, join(box.cwd, "notes.md"))]);
					checks.ok(`${test.name}: the executed read is observable while no reader holds its result`,
						JSON.stringify(actual.agentRoles) === JSON.stringify(["user", "assistant"])
						&& JSON.stringify(actual.sessionRoles) === JSON.stringify(["user", "assistant"])
						&& JSON.stringify(actual.acknowledgements) === JSON.stringify(["memory:toolUse"])
						&& actual.executed === true && actual.read === true, JSON.stringify(actual));
					checks.ok(`${test.name}: no session content reaches the sandbox outside the fixture input`, leaked.length === 0,
						JSON.stringify(leaked));
					checks.ok(`${test.name}: ${hold.kind === "result"
						? "the result ACK precedes the post-result prompt and the final ACK"
						: "a refused result append is never acknowledged"}`,
						hold.kind === "result"
							? acks.at(-1) !== undefined
								&& JSON.stringify(acks.at(-1)) === JSON.stringify(["memory:toolUse", "memory:toolResult", "memory:stop"])
							: acks.length === 1 && JSON.stringify(acks[0]) === JSON.stringify(["memory:toolUse"]), JSON.stringify(acks));
					if (hold.kind === "result") {
						const readersFile = `${hold.reached}.readers`;
						const readers = existsSync(readersFile) ? JSON.parse(readFileSync(readersFile, "utf8")) : undefined;
						const published = test.resultText ?? nonce;
						// The lane's final answer quotes the read-result line of its continuation prompt.
						const continuation = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : undefined;
						checks.ok(`${test.name}: the acknowledged result is what the manager, agent history and continuation carry`,
							readers?.managerHas === true && readers?.agentHas === true && continuation === published,
							JSON.stringify({ readers, continuation }));
						if (test.retained !== undefined) {
							const bytesFile = `${hold.reached}.bytes`;
							const observed = existsSync(bytesFile) ? JSON.parse(readFileSync(bytesFile, "utf8")) : undefined;
							const expected = test.retainedShape === undefined ? 7 : observed?.expected;
							const expectedReaders = JSON.stringify({ live: expected, [test.retainedShape ? "receipt" : "manager"]: expected });
							const authority = test.retainedShape ? "the receipt" : "the manager";
							checks.ok(`${test.name}: a retained byte view changed after its ACK leaves ${authority} and agent history unchanged`,
								expected !== undefined && JSON.stringify(observed?.before) === expectedReaders && JSON.stringify(observed?.after) === expectedReaders,
								JSON.stringify(observed));
						}
					}
				} else if (hold.kind === "detach") {
					const toolCall = assistants[0]?.content.find((block) => block.type === "toolCall");
					const preflight = existsSync(preflightLog) ? readFileSync(preflightLog, "utf8") : "";
					const turn = existsSync(`${preflightLog}.turn`) ? readFileSync(`${preflightLog}.turn`, "utf8") : "";
					checks.ok(`${test.name}: retained-reference mutation never changes the executed argument`,
						preflight === JSON.stringify({ path: "notes.md", toolCallId: toolCall?.id }) + "\n"
						&& toolCall?.arguments.path === "notes.md" && turn === preflight);
				}
			}
			if (test.none) {
				checks.ok(`${test.name}: no session transcript in sandbox store`, observed.length === 0,
					`found ${observed.length} session messages`);
			} else if (!test.stage?.refuse) {
				const calls = assistants.flatMap((message) => message.content.filter((block) => block.type === "toolCall"));
				const resultsMatch = results.length === (test.result === undefined ? 0 : expectedReasons.filter((reason) => reason === "toolUse").length)
					&& calls.length === results.length && results.every((r) => calls.some((c) => c.id === r.toolCallId && c.name === r.toolName)
						&& (test.result === "error" ? r.isError === true : r.isError === false && JSON.stringify(r.content).includes(nonce)));
				checks.ok(`${test.name}: ordered committed history and matched results`,
					JSON.stringify(assistants.map((m) => m.stopReason)) === JSON.stringify(expectedReasons) && resultsMatch
					&& observed.filter((m) => m.role === "user").length === (test.second && !test.cause ? 2 : 1)
					&& (test.text === undefined || JSON.stringify(terminal?.content.filter((block) => block.type === "text"))
						=== JSON.stringify([{ type: "text", text: test.text }]))
					&& (test.transport === undefined || terminal?.errorMessage === test.transport)
					&& (test.cause === undefined || (terminal?.errorMessage === failed(test.cause) && terminal?.failureSource === "local"
						&& !terminal.content.some((block) => block.type === "text" || block.type === "toolCall"))),
					JSON.stringify({ roles: observed.map((m) => m.role), reasons: assistants.map((m) => m.stopReason), error: terminal?.errorMessage }));
			}
			saveEvidence(evidenceSlug, test.name, result, { starts, prompts, reaped, messages: observed, checkpoint: result.checkpoint, timing });
		} finally {
			if (holderFile && existsSync(holderFile)) {
				try {
					process.kill(Number(readFileSync(holderFile, "utf8")), "SIGTERM");
				} catch (error) {
					if (error.code !== "ESRCH") throw error;
				}
			}
			box.cleanup();
		}
	}
	checkRealAuthUnchanged(checks, guard);
	return checks.finish();
}

const argv = process.argv.slice(2);
if (argv[0] === "--self-test" || argv[0] === "--settlement-only" || argv[0] === "--durable-staging") {
	installCleanupHooks();
	const evidenceSlug = flagValue(argv, "--evidence");
	const run = argv[0] !== "--self-test"
		? driveHeadlessSettlement({
			evidenceSlug, casePrefix: flagValue(argv, "--case-prefix"),
			durableStaging: argv[0] === "--durable-staging",
		})
		: driveLaneTurn({ evidenceSlug })
			.then((lane) => driveMissingAgentTurn({ evidenceSlug }).then((missing) => lane && missing))
			.then((pass) => driveCredentialEchoTurn({ evidenceSlug }).then((echo) => pass && echo))
			.then((pass) => driveReplyRegressions({ evidenceSlug }).then((replies) => pass && replies))
			.then((pass) => driveHeadlessSettlement({ evidenceSlug }).then((settled) => pass && settled));
	run.then(
		(pass) => process.exit(pass ? 0 : 1),
		(error) => {
			process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
			process.exit(1);
		},
	);
} else {
	process.stderr.write("usage: node mistral-sub-qa.mjs (--self-test | --settlement-only | --durable-staging --child node) [--case-prefix <prefix>] [--evidence <slug>]\n");
	process.exit(2);
}
