#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { guardRealAuth, installCleanupHooks, makeSandbox, repoRoot } from "../lib/common.mjs";
import { hermeticEnv } from "../lib/mock-loop-support.mjs";
import { RpcClient } from "../lib/rpc-client.mjs";

const modelId = "mistral-large-4-0";
const bound = { timeoutMs: 120_000 };
const sha = (value) => createHash("sha256").update(value).digest("hex");
const finalOf = (input) => `<unavailable-tool-call name="gone">${sha(input)}</unavailable-tool-call>`;
const marker = () => randomBytes(12).toString("hex");

function setup(box) {
	const controller = join(box.dir, "controller");
	mkdirSync(controller);
	const bin = join(controller, "vibe-acp.mjs");
	const script = join(controller, "wire.json");
	const prompts = join(controller, "prompts");
	const starts = join(controller, "starts");
	const received = join(controller, "received.jsonl");
	const writerEvents = join(controller, "writer.jsonl");
	const audit = join(controller, "writer-probe.mjs");
	writeFileSync(audit, [
		'import fs from "node:fs";',
		'import fsp from "node:fs/promises";',
		'import { syncBuiltinESMExports } from "node:module";',
		'import { resolve } from "node:path";',
		'const append = fs.appendFileSync;',
		`const root = ${JSON.stringify(box.dir + "/")};`,
		`const outside = ${JSON.stringify(controller + "/")};`,
		`const out = ${JSON.stringify(writerEvents)};`,
		'function note(method, path) {',
		'  if (typeof path !== "string") return;',
		'  const absolute = resolve(path);',
		'  if (!absolute.startsWith(root) || absolute.startsWith(outside)) return;',
		'  append(out, JSON.stringify({method, path:absolute.slice(root.length)}) + "\\n");',
		'}',
		'for (const [owner, names] of [[fs, ["writeFileSync","appendFileSync","openSync"]], [fsp, ["writeFile","appendFile","open"]]]) {',
		'  for (const method of names) {',
		'    const original = owner[method];',
		'    owner[method] = function (path, ...args) {',
		'      if (!method.startsWith("open") || (typeof args[0] === "string" ? /[aw+]/.test(args[0]) : (args[0] & 3) !== 0)) note(method, path);',
		'      return original.call(this, path, ...args);',
		'    };',
		'  }',
		'}',
		'syncBuiltinESMExports();',
	].join("\n"));
	writeFileSync(script, JSON.stringify([
		{ when: "Fresh work.", text: "FINAL_ANSWER\nfresh", forbid: "assistant tool call gone" },
		{ when: "Warm session.", text: "FINAL_ANSWER\nwarm" },
		{ quoteDerived: true },
	]));
	const fixture = pathToFileURL(join(repoRoot(), "packages/coding-agent/test/fixtures/fake-acp-agent.mjs"));
	writeFileSync(bin, [
		`#!${process.execPath}`,
		'import { appendFileSync } from "node:fs";',
		`appendFileSync(${JSON.stringify(starts)}, process.pid + "\\n");`,
		'process.env.FAKE_ACP_MODE = "exact";',
		`process.env.FAKE_ACP_SCRIPT = ${JSON.stringify(script)};`,
		`process.env.FAKE_ACP_PROMPT_LOG = ${JSON.stringify(prompts)};`,
		`process.env.FAKE_ACP_RECEIVED_LOG = ${JSON.stringify(received)};`,
		`await import(${JSON.stringify(fixture.href)});`,
	].join("\n"), { mode: 0o700 });
	const env = {
		...hermeticEnv(box.env), MISTRAL_VIBE_ACP_BIN: bin, VIBE_HOME: join(box.dir, "vibe-home"),
		NODE_OPTIONS: `--import=${pathToFileURL(audit).href}`,
		PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
	};
	process.env.PI_RUNTIME = "node";
	return {
		controller,
		start: () => new RpcClient({ cwd: box.cwd, env, extraArgs: ["--multi-session", "--no-extensions"] }),
		count: () => readFileSync(starts, "utf8").trim().split("\n").length,
		received: () => readFileSync(received, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)),
		writes: () => existsSync(writerEvents)
			? readFileSync(writerEvents, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
			: [],
		assertAllPrompted: () => assert.equal(readFileSync(starts, "utf8"), readFileSync(prompts, "utf8")),
	};
}

const controllerPath = (name) => name === "controller" || name.startsWith("controller/");
const sessionLog = "agent/logs/session.log";
// Short-lived host coordination, not session records. The closed sandbox is still
// compared byte-for-byte (and scanned for canaries under these directories too).
function hostCoordination(name) {
	return name === sessionLog || (typeof name === "string" && (
		/^agent\/(?:auth|trust|hooks-state|models-store)\.json\.lock(?:\.owner)?$/.test(name)
		|| /^agent\/retired-sessions\/[0-9a-f-]+\.json\.lock(?:\.owner)?$/.test(name)
		|| /^agent\/extensions\/goal\/no-session\/[0-9a-f]+\/\.goal-lock-[0-9a-f]+(?:\.owner)?$/.test(name)
		|| /^agent\/schedule\/runners\/\d+\.json(?:\.\d+\.[0-9a-f]+\.tmp)?$/.test(name)
	));
}
function snapshot(root, scan = []) {
	return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
		const path = join(entry.parentPath, entry.name);
		const name = relative(root, path);
		if (controllerPath(name)) return [];
		if (!entry.isFile()) return [name];
		const data = readFileSync(path);
		for (const canary of scan) assert.ok(!data.includes(canary), `found session canary in ${name}`);
		return [name === sessionLog ? name : `${name} ${sha(data)}`];
	}).sort();
}

async function drainWatcher(watcher, { root, path }) {
	const sentinel = relative(root, path);
	const observed = Promise.withResolvers();
	const listener = (_event, name) => {
		if (name === sentinel) observed.resolve();
	};
	watcher.on("change", listener);
	const timeout = setTimeout(() => observed.reject(new Error("filesystem observer did not reach its end marker")), 5_000);
	try {
		writeFileSync(path, "");
		await observed.promise;
	} finally {
		clearTimeout(timeout);
		watcher.off("change", listener);
	}
}

async function data(client, cmd) {
	const response = await client.send(cmd, bound);
	assert.equal(response.success, true, JSON.stringify(response));
	return response.data ?? {};
}
const open = (client, box, persistence, durableSessionId) =>
	data(client, { type: "open_session", cwd: box.cwd,
		...(persistence === "none" ? { persistence } : {}), provider: "mistral-sub", modelId, durableSessionId });
const history = async (client, sessionId) =>
	(await data(client, { type: "get_messages", sessionId })).messages.filter((message) => message.role !== "custom");
const find = (client, durableSessionId) => data(client, { type: "find_session", durableSessionId });
const closeSession = (client, sessionId, retire = false) => data(client, { type: "close_session", sessionId, retire });

async function submit(client, sessionId, message) {
	const previous = new Set(client.events);
	await Promise.all([
		client.waitForEvent((event) => event.type === "agent_idle" && event.sessionId === sessionId && !previous.has(event), bound),
		data(client, { type: "prompt", sessionId, message }),
	]);
}

async function stop(client) {
	if (client.child.exitCode !== null) return;
	const closed = once(client.child, "close", { signal: AbortSignal.timeout(20_000) });
	client.close();
	const [code, signal] = await closed;
	assert.deepEqual([code, signal], [0, null], client.stderr);
}

async function persistentQuoteReplay() {
	const box = makeSandbox("mistral-quote-replay");
	const fixture = setup(box);
	const canary = marker();
	let host = fixture.start();
	try {
		await data(host, { type: "get_protocol_info" });
		const opened = await open(host, box, "file");
		await submit(host, opened.sessionId, `Quote fixture:${canary}`);
		const first = await history(host, opened.sessionId);
		assert.deepEqual(first.map(({ role }) => role), ["user", "assistant"]);
		const persisted = (await data(host, { type: "get_state", sessionId: opened.sessionId })).sessionFile;
		const disk = readFileSync(persisted, "utf8");
		assert.ok(disk.includes(sha(canary)));
		await closeSession(host, opened.sessionId);
		const firstPid = host.child.pid;
		await stop(host);
		host = fixture.start();
		assert.notEqual(host.child.pid, firstPid);
		await data(host, { type: "get_protocol_info" });
		const resumed = await data(host, { type: "open_session", cwd: box.cwd, sessionPath: persisted });
		assert.deepEqual(await history(host, resumed.sessionId), first);
		await submit(host, resumed.sessionId, "Fresh work.");
		const after = await history(host, resumed.sessionId);
		assert.deepEqual(after.map(({ role }) => role), ["user", "assistant", "user", "assistant"]);
		assert.deepEqual(after.slice(0, 2), first);
		assert.equal(after[3].stopReason, "stop", after[3].errorMessage);
		assert.deepEqual(after[3].content.filter(({type}) => type === "text").map(({text}) => text), ["fresh"]);
		const replay = fixture.received()[1];
		assert.ok(replay.includes(finalOf(canary)), "peer did not receive the exact quote");
		assert.ok(!replay.includes("assistant tool call gone"), "quote was replayed as a tool action");
		assert.equal(fixture.count(), 2);
		fixture.assertAllPrompted();
		await closeSession(host, resumed.sessionId);
		await stop(host);
		console.log("PASS: real file-backed RPC process reload replays the sealed quote as assistant text, never a tool call");
	} finally {
		host.close();
		box.cleanup();
	}
}

async function restartMemory() {
	const box = makeSandbox("mistral-restart");
	const fixture = setup(box);
	const canary = marker();
	const durableSessionId = `0195f0c6-8d0e-7000-8000-${randomBytes(6).toString("hex")}`;
	let host = fixture.start();
	let watcher;
	try {
		const info = await data(host, { type: "get_protocol_info" });
		assert.ok(info.capabilities.includes("session_persistence_none"));
		const warmId = `0195f0c6-8d0e-7000-8000-${randomBytes(6).toString("hex")}`;
		const warm = await open(host, box, "none", warmId);
		await submit(host, warm.sessionId, "Warm session.");
		await closeSession(host, warm.sessionId, true);
		assert.deepEqual(await find(host, warmId), { unknown: true });
		const before = snapshot(box.dir);
		const writesBefore = fixture.writes().length;
		const events = [];
		watcher = watch(box.dir, { recursive: true }, (kind, name) => {
			if (name === null || !controllerPath(name)) events.push({ kind, name });
		});
		const opened = await open(host, box, "none", durableSessionId);
		assert.equal(opened.sessionPath, undefined);
		const sessionId = opened.sessionId;
		assert.deepEqual(await find(host, durableSessionId), { unknown: true });
		const { sessions } = await data(host, { type: "list_sessions" });
		assert.equal(sessions.find((row) => row.sessionId === sessionId)?.persistence, "none");
		assert.equal((await data(host, { type: "get_state", sessionId })).sessionFile, undefined);
		const secondCanary = marker();
		await submit(host, sessionId, `Quote fixture:${canary}`);
		await submit(host, sessionId, `Quote fixture:${secondCanary}`);
		const messages = await history(host, sessionId);
		assert.deepEqual(messages.map(({ role }) => role), ["user", "assistant", "user", "assistant"]);
		for (const [answer, input] of [[messages[1], canary], [messages[3], secondCanary]]) {
			assert.equal(answer.stopReason, "stop", `${answer.errorMessage}; peer history has marker: ${
				fixture.received().map((prompt) => prompt.includes(input)).join(",")
			}`);
			assert.deepEqual(answer.content.filter(({ type }) => type === "text").map(({ text }) => text), [finalOf(input)]);
		}
		assert.equal(fixture.count(), 3, "two fresh starts including neither a replay nor a nudge (plus warmup)");
		await closeSession(host, sessionId);
		const retirement = await open(host, box, "none", durableSessionId);
		assert.deepEqual(await history(host, retirement.sessionId), []);
		await submit(host, retirement.sessionId, `Quote fixture:${canary}`);
		await closeSession(host, retirement.sessionId, true);
		assert.deepEqual(await find(host, durableSessionId), { unknown: true });
		const firstPid = host.child.pid;
		await stop(host);

		host = fixture.start();
		assert.notEqual(host.child.pid, firstPid);
		assert.deepEqual(await find(host, durableSessionId), { unknown: true });
		const reopened = await open(host, box, "none", durableSessionId);
		assert.deepEqual(await history(host, reopened.sessionId), []);
		assert.equal(fixture.count(), 4, "opening after process restart must not automatically start ACP");
		await submit(host, reopened.sessionId, "Fresh work.");
		assert.equal(fixture.count(), 5, "one ACP child only after fresh input");
		const fresh = await history(host, reopened.sessionId);
		assert.deepEqual(fresh.map(({ role }) => role), ["user", "assistant"]);
		assert.equal(fresh[1].stopReason, "stop", fresh[1].errorMessage);
		assert.deepEqual(fresh[1].content.filter(({ type }) => type === "text").map(({ text }) => text), ["fresh"]);
		await closeSession(host, reopened.sessionId);
		await stop(host);
		await drainWatcher(watcher, { root: box.dir, path: join(fixture.controller, "end-of-observation") });
		const after = snapshot(box.dir, [canary, sha(canary), secondCanary, sha(secondCanary)]);
		const existing = new Set(before);
		const remaining = new Set(after);
		assert.deepEqual({
			added: after.filter((name) => !existing.has(name)),
			removed: before.filter((name) => !remaining.has(name)),
		}, { added: [], removed: [] });
		assert.deepEqual(events.filter(({ name }) => !hostCoordination(name)), []);
		assert.deepEqual(fixture.writes().slice(writesBefore).filter(({ path }) =>
			path.startsWith("sessions/") || path.endsWith(".jsonl")
			|| (path.startsWith("agent/retired-sessions/") && !hostCoordination(path)),
		), []);
		fixture.assertAllPrompted();
		console.log("PASS: real RPC process restart, two same-session quotes, close/retire/fresh reopen and no session-file events");
	} finally {
		watcher?.close();
		host.close();
		box.cleanup();
	}
}

async function persistentControl() {
	const box = makeSandbox("mistral-restart-disk-control");
	const fixture = setup(box);
	const events = [];
	const host = fixture.start();
	const watcher = watch(box.dir, { recursive: true }, (kind, name) => events.push({ kind, name }));
	try {
		await data(host, { type: "get_protocol_info" });
		const opened = await open(host, box, "file");
		await submit(host, opened.sessionId, "Fresh work.");
		const state = await data(host, { type: "get_state", sessionId: opened.sessionId });
		await closeSession(host, opened.sessionId);
		await stop(host);
		await drainWatcher(watcher, { root: box.dir, path: join(fixture.controller, "end-of-observation") });
		assert.ok(readFileSync(state.sessionFile, "utf8").includes("Fresh work."));
		assert.ok(events.some(({ name }) => name === relative(box.dir, state.sessionFile)));
		assert.ok(fixture.writes().some(({ path }) => path === relative(box.dir, state.sessionFile)),
			"write-attempt probe was not active for the real writer");
		console.log("PASS: separate file-backed process produces session bytes and observable file events");
	} finally {
		watcher.close();
		host.close();
		box.cleanup();
	}
}

const mode = process.argv[2];
if (!["--self-test", "--memory-only", "--replay-only"].includes(mode)) {
	throw new Error("usage: node mistral-sub-restart-qa.mjs --self-test|--memory-only|--replay-only");
}
installCleanupHooks();
if (!process.argv.includes("--child")) process.argv.push("--child", "node");
const credentialGuard = guardRealAuth();
try {
	if (mode !== "--replay-only") await restartMemory();
	if (mode === "--self-test") await persistentControl();
	if (mode !== "--memory-only") await persistentQuoteReplay();
} finally {
	credentialGuard.assertUnchanged();
}
