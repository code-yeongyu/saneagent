#!/usr/bin/env node
/**
 * Real CLI regression for alternating equivalent MCP discovery calls.
 * RPC deliberately keeps the todo-owed backstop enabled (print mode does not).
 *
 * node .agents/skills/senpi-qa/scripts/loop-guard-mcp-discovery-qa.mjs \
 *   --self-test [--output-dir /absolute/evidence/path]
 */
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { createChecks, evidenceDir, installCleanupHooks, makeSandbox, readJsonl, repoRoot, resolveBun } from "./lib/common.mjs";
import { startFakeModelServer } from "./lib/fake-model-server.mjs";
import { API_PRESETS, writeMockModelsJson } from "./lib/mock-loop-support.mjs";
import { RpcClient } from "./lib/rpc-client.mjs";

const API = "openai-completions";
const TOOL = "mcp_list_resources";
const TODO = "Keep the discovery task open";
const CATALOG = "- @mcp:context7/fixture://resource/one - fixture-resource (text/plain)";
const FUSE = "SENPI-QA-DISCOVERY-SCRIPT-EXHAUSTED";
const LIFECYCLE_TIMEOUT_MS = 45_000;
// Allow two discovery notices before blocking. Leave ample scripted retries
// for a regression or for the model to ignore the recovery message.
const MAX_DISPATCHES = 12;
const MCP_READY = "native-mcp-ready";
const DISCOVERY_TURNS = Array.from({ length: 24 }, (_, i) => ({
	toolCalls: [{ id: `call_discovery_${i + 1}`, name: TOOL, args: i % 2 === 0 ? {} : { server: "context7" } }],
}));
const TURNS = [
	{ holdUntil: MCP_READY, toolCalls: [{ id: "call_open_todo", name: "todo", args: { op: "init", items: [TODO] } }] },
	...DISCOVERY_TURNS,
	{ text: FUSE },
];

function readSessionEntries(dir) {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
		.flatMap((entry) => readJsonl(readFileSync(join(entry.parentPath, entry.name), "utf8")));
}

function fixtureRunning(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		throw error;
	}
}

function providerMessageText({ content }) {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : (content ?? "");
}

async function portClosed(port) {
	const socket = createConnection({ host: "127.0.0.1", port });
	try {
		await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
		return false;
	} catch (error) {
		if (error.code === "ECONNREFUSED") return true;
		throw error;
	} finally {
		socket.destroy();
	}
}

async function stopClient(client) {
	const exited = once(client.child, "close", { signal: AbortSignal.timeout(5_000) });
	client.close();
	try {
		return (await exited)[0];
	} catch (error) {
		client.child.kill("SIGKILL");
		throw error;
	}
}

async function main() {
	installCleanupHooks();
	const outputIndex = process.argv.indexOf("--output-dir");
	const output = outputIndex === -1
		? evidenceDir("loop-guard-mcp-discovery")
		: resolve(process.argv[outputIndex + 1]);
	mkdirSync(output, { recursive: true });
	const checks = createChecks("loop-guard-mcp-discovery-qa.mjs");
	const box = makeSandbox("loop-guard-mcp-discovery");
	const pidFile = join(box.dir, "mcp-fixture.pid");
	const server = await startFakeModelServer({ turns: TURNS });
	let client;
	let stdout = "";
	let entries = [];
	let exitCode;
	let fixturePid;
	try {
		const preset = API_PRESETS[API];
		writeMockModelsJson(box.agentDir, server, API);
		writeFileSync(join(box.agentDir, "settings.json"), JSON.stringify({ todo: { turnEndBackstop: true } }));
		writeFileSync(join(box.agentDir, "mcp.json"), JSON.stringify({
			mcpServers: {
				context7: {
					command: resolveBun().command,
					args: [join(repoRoot(), "packages/coding-agent/test/mcp/fixtures/stdio-server.ts"), "--pid-file", pidFile],
				},
			},
		}));
		// Do not inherit provider variables, XDG dirs, auth overrides, proxies or preload hooks.
		const env = Object.fromEntries([
			"PATH", "HOME", "USERPROFILE", "TMPDIR", "NODE_COMPILE_CACHE", "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
			"SENPI_CODING_AGENT_DIR", "SENPI_CODING_AGENT_SESSION_DIR", "PI_OFFLINE", "PI_TELEMETRY", "SENPI_OMO_LOCAL_UPDATE",
		].filter((key) => box.env[key] !== undefined).map((key) => [key, box.env[key]]));
		client = new RpcClient({
			env,
			cwd: box.cwd,
			extraArgs: ["--provider", preset.provider, "--model", preset.modelId, "--no-extensions"],
		});
		client.child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
		await checks.run("RPC session reaches idle after all deferred wakes", async () => {
			const ack = await client.send({ type: "prompt", message: "Follow each scripted model turn." });
			if (!ack.success) throw new Error(JSON.stringify(ack));
			// The cold stdio catalog can register after the prompt starts. Hold the
			// first provider response until RPC reports the startup inventory change.
			try {
				await client.waitForEvent((event) => event.type === "loaded_surfaces_changed", { timeoutMs: 10_000 });
			} finally {
				server.releaseBarrier(MCP_READY);
			}
			await client.waitForEvent((event) => event.type === "agent_idle", { timeoutMs: LIFECYCLE_TIMEOUT_MS });
		});
		await checks.run("CLI exits cleanly on EOF", async () => {
			exitCode = await stopClient(client);
			if (exitCode !== 0) throw new Error(`exit=${exitCode}`);
		});
		entries = readSessionEntries(box.sessionDir);
		fixturePid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : undefined;
	} finally {
		writeFileSync(join(output, "cli-stdout.jsonl"), stdout);
		writeFileSync(join(output, "cli-stderr.txt"), client?.stderr ?? "");
		try {
			await server.stop();
		} finally {
			box.cleanup();
		}
	}

	const events = client.events;
	const toolEvents = events.filter((event) => event.toolName === TOOL);
	const attempts = toolEvents.filter((event) => event.type === "tool_execution_start");
	// Start events precede tool_call hooks and include blocked attempts. The native
	// tool reads its cache in-process; no MCP wire call is expected per dispatch.
	const dispatches = toolEvents.filter((event) => event.type === "tool_execution_end" && event.isError === false);
	const results = dispatches.map(({ toolCallId, result }) => ({
		toolCallId, scope: result.details?.server, text: result.content?.[0]?.text,
	}));
	const custom = (type) => entries.filter((entry) => entry.customType === type);
	const escalations = custom("loop-guard:escalation");
	const recoveries = custom("loop-guard:recovery");
	const todoOwed = custom("senpi.todo-owed");
	const openTodo = custom("senpi.todo-state").at(-1)?.data.phases.some((phase) =>
		phase.tasks.some((task) => task.content === TODO && task.status === "in_progress")) ?? false;
	const agentStarts = events.filter((event) => event.type === "agent_start").length;
	const recoveryMessage = recoveries[0]?.content;
	const recoveryRequest = server.requests.find((request) =>
		typeof recoveryMessage === "string" &&
		request.messages?.some((message) =>
			message.role === "user" && providerMessageText(message).includes(recoveryMessage)));
	const lastRun = events.findLastIndex((event) => event.type === "agent_start");
	const postRecoveryAttempts = events.slice(lastRun).filter((event) =>
		event.type === "tool_execution_start" && event.toolName === TOOL);
	const postRecoveryDispatches = results.filter(({ toolCallId }) =>
		postRecoveryAttempts.some((event) => event.toolCallId === toolCallId));
	const systemAborts = events.filter((event) => event.type === "agent_end" && event.abortSource === "system");
	const reachedFuse = stdout.includes(FUSE);
	checks.ok("native MCP tool advertised and both argument forms return the same catalog",
		server.requests[1]?.tools?.some((tool) => tool.function?.name === TOOL) &&
		results.some((result) => result.scope === "*") && results.some((result) => result.scope === "context7") &&
		results.every((result) => result.text === CATALOG), `successful dispatches=${results.length}`);
	checks.ok("TODO is open", openTodo);
	checks.ok("physical dispatch is bounded despite fresh IDs",
		results.length <= MAX_DISPATCHES && attempts.length > MAX_DISPATCHES &&
		new Set(attempts.map((event) => event.toolCallId)).size === attempts.length,
		`successful=${results.length} attempted=${attempts.length} bound=${MAX_DISPATCHES}`);
	checks.ok("one escalation and one provider-user recovery; bad recovery stops without another dispatch",
		escalations.length === 1 && recoveries.length === 1 && recoveryRequest !== undefined &&
		postRecoveryAttempts.length > 0 && postRecoveryDispatches.length === 0 &&
		systemAborts.length === 2 && !reachedFuse,
		`escalations=${escalations.length} recoveries=${recoveries.length} systemAborts=${systemAborts.length} ` +
		`recoveryReachedProvider=${!!recoveryRequest} recoveryAttempts=${postRecoveryAttempts.length} ` +
		`recoveryDispatches=${postRecoveryDispatches.length} fuse=${reachedFuse}`);
	checks.ok("open TODO does not restart the stopped chain",
		todoOwed.length === 0 && agentStarts === 2, `todoOwed=${todoOwed.length} agentStarts=${agentStarts}`);
	const cleanup = {
		providerClosed: await portClosed(server.port),
		fixtureExited: fixturePid !== undefined && !fixtureRunning(fixturePid),
		sandboxRemoved: !existsSync(box.dir),
	};
	checks.ok("fake provider, native MCP process, and sandbox cleaned up",
		Object.values(cleanup).every(Boolean), JSON.stringify(cleanup));
	const pass = checks.finish();
	writeFileSync(join(output, "summary.json"), `${JSON.stringify({
		pass, exitCode, attempts: attempts.length, results, openTodo, reachedFuse,
		escalations: escalations.length, recoveries: recoveries.length, recoveryReachedProvider: !!recoveryRequest,
		postRecoveryAttempts: postRecoveryAttempts.length, postRecoveryDispatches: postRecoveryDispatches.length,
		systemAborts: systemAborts.length, todoOwed: todoOwed.length, agentStarts, cleanup,
	}, null, 2)}\n`);
	process.stdout.write(`Evidence: ${output}\n`);
	process.exitCode = pass ? 0 : 1;
}

await main();
