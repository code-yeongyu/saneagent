import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	calculateCost,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Message,
	type Model,
	type Tool,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AcpClient, decidePermissionOutcome } from "../../src/core/extensions/builtin/antigravity-acp/acp-client.ts";
import { createAntigravityAuthConfig } from "../../src/core/extensions/builtin/antigravity-acp/auth.ts";
import {
	AVAILABILITY_CACHE_TTL_MS,
	createAgyAuthStatusReader,
	probeAgyAuthStatus,
} from "../../src/core/extensions/builtin/antigravity-acp/availability.ts";
import { stopBridgeServer } from "../../src/core/extensions/builtin/antigravity-acp/bridge-server.ts";
import {
	ACP_CLIENT_INFO,
	BRIDGE_TOOL_PREFIX,
	SENTINEL_API_KEY,
} from "../../src/core/extensions/builtin/antigravity-acp/constants.ts";
import { agyChildEnvironment } from "../../src/core/extensions/builtin/antigravity-acp/environment.ts";
import antigravityAcpExtension, {
	collectToolSearchMatchesForAntigravity,
	formatToolSearchContentForBridge,
} from "../../src/core/extensions/builtin/antigravity-acp/index.ts";
import {
	parseAgyAcpModels,
	rememberCatalogEntries,
	resolveAgyModelTarget,
	STATIC_AGY_MODELS,
	toProviderModels,
} from "../../src/core/extensions/builtin/antigravity-acp/models.ts";
import {
	renderBootstrap,
	renderBootstrapBlocks,
	renderLateToolResultBlocks,
	renderMessagesAsText,
	renderUserTurnBlocks,
} from "../../src/core/extensions/builtin/antigravity-acp/prompt.ts";
import {
	activeSessionCount,
	assistantMessageDigest,
	closeAllSessions,
	closeSession,
	configureSessionModel,
	detachParkedTools,
	findContinuationDeltaStart,
	getBinding,
	getSession,
	messageAnchorDigest,
	messagePrefixDigest,
	prepareAgySession,
	refreshSessionConfig,
	seedBinding,
	startAgySession,
} from "../../src/core/extensions/builtin/antigravity-acp/session.ts";
import {
	loadAntigravityAcpSettingsFromDisk,
	parseAntigravityAcpSettings,
} from "../../src/core/extensions/builtin/antigravity-acp/settings.ts";
import {
	bridgeTools,
	classifyError,
	createAntigravityStream,
	MAX_BRIDGE_TOOLS_BYTES,
} from "../../src/core/extensions/builtin/antigravity-acp/stream.ts";
import { ToolCallQueue } from "../../src/core/extensions/builtin/antigravity-acp/tool-bridge.ts";
import {
	acquireWorkspaceOwnership,
	hashTools,
	hasLiveWorkspaceOwner,
	prepareSessionWorkspace,
	pruneStaleSessionWorkspaces,
	releaseWorkspaceOwnership,
} from "../../src/core/extensions/builtin/antigravity-acp/workspace.ts";

const FAKE_ACP_SOURCE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const stateDir = process.cwd();
const logFile = process.env.FAKE_ACP_LOG || join(stateDir, "fake-acp-rpc.jsonl");
const log = (entry) => {
  if (args[0] === "acp" && !args.includes("--help")) {
    appendFileSync(logFile, JSON.stringify(entry) + "\\n");
  }
};

log({ argv: args, envKeys: Object.keys(process.env).sort(), noProxy: process.env.NO_PROXY });

if (args[0] === "acp" && args.includes("--help")) {
  process.stdout.write("Usage: agy acp\\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write("gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\ngemini-3.8-flash-low\\tGemini 3.8 Flash (Low)\\n");
  process.exit(0);
}

let activeSessionId = undefined;
let activeMcpUrl = undefined;
let activeMcpAuth = undefined;
let activeSystemAppend = "";
let activeModel = "gemini-4-neon";
let activeThought = "high";
const cancelledPrompts = new Set();
let staleIdleConfigSid = undefined;

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sendUpdate = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

async function mcpPost(method, params = {}) {
  const res = await fetch(activeMcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: activeMcpAuth },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

let nextServerReq = 1;
const pendingServerReplies = new Map();
function askPermission(toolCall) {
  const id = "srv-" + (nextServerReq++);
  return new Promise((resolve) => {
    pendingServerReplies.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: activeSessionId,
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  });
}

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if ("id" in msg && !("method" in msg)) {
      const r = pendingServerReplies.get(msg.id);
      if (r) { pendingServerReplies.delete(msg.id); r(msg.result); }
      continue;
    }
    void handle(msg);
  }
});

async function handle(msg) {
  const { id, method, params = {} } = msg;
  log({ method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.14" },
        authMethods: [{ id: "gemini-api-key" }, { id: "agent-platform" }],
      },
    });
    return;
  }

  if (method === "authenticate") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/new" || method === "session/resume") {
    const sid = method === "session/resume" ? params.sessionId : "conv-" + Math.random().toString(16).slice(2, 10);
    const convFile = join(stateDir, ".conv-" + sid + ".json");
    if (method === "session/resume" && !existsSync(convFile)) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Missing session " + sid } });
      return;
    }
    activeSessionId = sid;
    const mcp = (params.mcpServers || [])[0];
    activeMcpUrl = mcp?.url;
    activeMcpAuth = mcp?.headers?.find(h => h.name === "Authorization")?.value || "";
    activeSystemAppend = params._meta?.antigravity?.systemPrompt?.append || "";
    if (!existsSync(convFile)) writeFileSync(convFile, JSON.stringify({ history: [] }));
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: sid,
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
            { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
            { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          ],
          currentModelId: "gemini-4-neon-high",
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
              { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (staleIdleConfigSid !== undefined) {
      sendUpdate(staleIdleConfigSid, {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", category: "model", currentValue: activeModel, options: [{ value: "gemini-4-neon" }, { value: "gemini-3.8-flash" }, { value: "claude-opus-5-5" }] },
          { id: "thought_level", category: "thought_level", currentValue: activeThought, options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
      });
      staleIdleConfigSid = undefined;
    }
    if (params.configId === "model") activeModel = params.value;
    if (params.configId === "thought_level") activeThought = params.value;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [
          { id: "model", category: "model", currentValue: activeModel, options: [{ value: "gemini-4-neon" }, { value: "gemini-3.8-flash" }, { value: "claude-opus-5-5" }] },
          { id: "thought_level", category: "thought_level", currentValue: activeThought, options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
      },
    });
    return;
  }

  if (method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/cancel") {
    cancelledPrompts.add(params.sessionId);
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    cancelledPrompts.delete(sid);
    const convFile = join(stateDir, ".conv-" + sid + ".json");
    const conv = existsSync(convFile) ? JSON.parse(readFileSync(convFile, "utf8")) : { history: [] };
    const textJoined = (params.prompt || []).filter(b => b.type === "text").map(b => b.text).join("\\n");
    const images = (params.prompt || []).filter(b => b.type === "image");
    conv.history.push(textJoined);
    writeFileSync(convFile, JSON.stringify(conv));

    if (textJoined.includes("EMIT_NAMELESS_BUILTIN_CALL")) {
      sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-ambig", title: "Run command: echo mcp_senpi-host_read", status: "in_progress" });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("EMIT_STALE_IDLE_CONFIG")) {
      // The snapshot is held back and sent while the next turn is configuring, so it arrives idle.
      staleIdleConfigSid = sid;
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_IDLE_REPLY" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("EMIT_CONFIG_DRIFT")) {
      sendUpdate(sid, {
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "model", category: "model", currentValue: "claude-opus-5-5", options: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }] },
          { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
        ],
      });
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DRIFTED_REPLY" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("COALESCE_TEXT_AND_TOOL")) {
      const callPromise = mcpPost("tools/call", { name: "read", arguments: { path: "co.txt" } });
      setTimeout(() => {
        sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BEFORE_TOOL_TEXT" } });
      }, 5);
      const mcpResult = await callPromise;
      const toolText = (mcpResult.result?.content || []).filter(c => c.type === "text").map(c => c.text).join("");
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AFTER_TOOL=" + toolText } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("CALL_MCP_HANG_CANCEL:")) {
      const m = /CALL_MCP_HANG_CANCEL:([^:\\s]+):(\\{[^\\n]*\\})/.exec(textJoined);
      const toolName = m[1];
      const toolArgs = JSON.parse(m[2]);
      const callPromise = mcpPost("tools/call", { name: toolName, arguments: toolArgs });
      // Deliberately ignore session/cancel so cancelTurn times out and tests replacement recovery.
      await callPromise;
      return;
    }

    if (textJoined.includes("TRIGGER_QUOTA_NOTICE")) {
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): quota exceeded\\n" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (textJoined.includes("TEST_PERMISSION")) {
      const deniedRes = await askPermission({ name: "run_command", title: "Run command" });
      const allowedRes = await askPermission({ name: "mcp_senpi-host_read", title: "Run mcp_senpi-host_read" });
      sendUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PERMS:" + deniedRes.outcome.optionId + ":" + allowedRes.outcome.optionId },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 1 } } });
      return;
    }

    if (textJoined.includes("SEVEN_READS") || textJoined.includes("LATE_SIBLING") || textJoined.includes("NO_SIBLING")) {
      const seven = textJoined.includes("SEVEN_READS");
      const late = textJoined.includes("LATE_SIBLING");
      const read = async n => {
        const result = await mcpPost("tools/call", { name: "read", arguments: { path: "book-" + n } });
        if (result.error || result.result?.isError) throw new Error("read rejected");
        return (result.result?.content || []).map(c => c.text).join("");
      };
      let values = [];
      if (seven) { for (let i = 0; i < 7; i++) values.push(await read(i)); }
      else if (late) { values = await Promise.all([read(0), new Promise(r => setTimeout(r, 65)).then(() => read(1))]); }
      else values = [await read(0)];
      sendUpdate(sid, {sessionUpdate:"agent_message_chunk", content:{type:"text",text:values.join("|")}});
      send({jsonrpc:"2.0",id,result:{stopReason:"end_turn"}});
      return;
    }
    if (textJoined.includes("CANCEL_ACTIVE_PROMPT")) {
      sendUpdate(sid,{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready for cancellation"}});
      while (!cancelledPrompts.has(sid)) await new Promise(r => setTimeout(r, 5));
      send({jsonrpc:"2.0",id,result:{stopReason:"cancelled"}});
      return;
    }
    if (textJoined.includes("CALL_MCP_PARALLEL")) {
      const listRes = await mcpPost("tools/list");
      const [resA, resB] = await Promise.all([
        mcpPost("tools/call", { name: "read", arguments: { path: "a.txt" } }),
        mcpPost("tools/call", { name: "grep", arguments: { pattern: "hi" } }),
      ]);
      const outA = (resA.result?.content || []).map(c => c.text).join("");
      const outB = (resB.result?.content || []).map(c => c.text).join("");
      sendUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PARALLEL_OUT=" + outA + "+" + outB + "|TOOLS=" + listRes.result.tools.length },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 8 } },
      });
      return;
    }

    if (textJoined.includes("CALL_MCP:")) {
      const m = /CALL_MCP:([^:\\s]+):(\\{[^\\n]*\\})/.exec(textJoined);
      const toolName = m[1];
      const toolArgs = JSON.parse(m[2]);
      const listRes = await mcpPost("tools/list");
      const perm = await askPermission({ name: "mcp_senpi-host_" + toolName, title: "Run mcp_senpi-host_" + toolName });
      if (perm.outcome.optionId !== "allow") {
        send({ jsonrpc: "2.0", id, error: { code: -32001, message: "Denied" } });
        return;
      }
      sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning tool call" } });
      const callPromise = mcpPost("tools/call", { name: toolName, arguments: toolArgs });
      const checkCancel = setInterval(() => {
        if (cancelledPrompts.has(sid)) {
          clearInterval(checkCancel);
          send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 5, outputTokens: 2 } } });
        }
      }, 10);
      const mcpResult = await callPromise;
      clearInterval(checkCancel);
      if (cancelledPrompts.has(sid)) return;
      const toolText = (mcpResult.result?.content || []).filter(c => c.type === "text").map(c => c.text).join("");
      const toolImages = (mcpResult.result?.content || []).filter(c => c.type === "image").map(c => c.mimeType + ":" + c.data);
      const imgTag = toolImages.length > 0 ? "|TOOL_IMAGES=" + toolImages.join(",") : "";
      sendUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "TOOLS=" + listRes.result.tools.length + "|TOOL_OUT=" + toolText + imgTag },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 12, cachedReadTokens: 5, thoughtTokens: 4 } },
      });
      return;
    }

    if (textJoined.includes("Results for your earlier host tool call")) {
      const listRes = activeMcpUrl ? await mcpPost("tools/list") : { result: { tools: [] } };
      const toolNames = (listRes.result?.tools || []).map(t => t.name).join(",");
      const discoveredName = /- mcp_senpi-host_(\\S+) —/.exec(textJoined)?.[1];
      const called = discoveredName && listRes.result?.tools.some(t => t.name === discoveredName)
        ? await mcpPost("tools/call", { name: discoveredName, arguments: {} })
        : undefined;
      const receipt = called?.result?.content?.map(c => c.text).join("") ?? "";
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE_RECEIVED:" + toolNames + ":" + receipt + ":" + activeModel + ":" + activeThought + ":" + textJoined.slice(-120) } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 8 } } });
      return;
    }

    if (textJoined.includes("EMIT_FAILED_TOOL_CALL")) {
      sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-fail", name: "mcp_superhuman_list_accounts", status: "failed" });
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SURVIVED_FAILED_CALL" } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("EMIT_BUILTIN_TOOL_CALL")) {
      sendUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "tc-builtin", name: "run_command", status: "in_progress" });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
      return;
    }

    if (textJoined.includes("RECALL_HISTORY")) {
      sendUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HIST:" + conv.history.join("||") } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 6 } } });
      return;
    }

    sendUpdate(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about " + activeModel + "/" + activeThought } });
    sendUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "MODEL=" + activeModel + "|THOUGHT=" + activeThought + "|IMAGES=" + images.length + "|SYS=" + activeSystemAppend.slice(0, 40) + "|MSG=" + textJoined,
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 20, outputTokens: 10, cachedReadTokens: 3, cachedWriteTokens: 1, thoughtTokens: 4, totalTokens: 34 },
      },
    });
  }
}
`;

const roots: string[] = [];
function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

const testModel: Model<Api> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon via Antigravity",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "antigravity-acp",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

async function collectStream(
	stream: AsyncIterable<AssistantMessageEvent>,
): Promise<{ events: AssistantMessageEvent[]; final: AssistantMessage }> {
	const events: AssistantMessageEvent[] = [];
	let final: AssistantMessage | undefined;
	for await (const ev of stream) {
		events.push(ev);
		if (ev.type === "done") final = ev.message;
		if (ev.type === "error") final = ev.error;
	}
	if (!final) throw new Error("stream finished without terminal event");
	return { events, final };
}

function makeFakeBinary(dir: string): string {
	const binPath = join(dir, "fake-agy.mjs");
	const source = FAKE_ACP_SOURCE.replace("#!/usr/bin/env node", `#!${process.execPath}`);
	writeFileSync(binPath, source, "utf8");
	chmodSync(binPath, 0o755);
	return binPath;
}

function readLog(logPath: string): Array<Record<string, unknown>> {
	if (!existsSync(logPath)) return [];
	return readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

function readWorkspaceLogs(agentDir: string): Array<Record<string, unknown>> {
	const wsRoot = join(agentDir, "antigravity-acp/workspaces");
	if (!existsSync(wsRoot)) return [];
	const rows: Array<Record<string, unknown>> = [];
	for (const file of readDirFiles(wsRoot)) {
		if (file.endsWith("fake-acp-rpc.jsonl")) rows.push(...readLog(file));
	}
	return rows;
}

afterEach(async () => {
	await closeAllSessions();
	await stopBridgeServer();
	delete process.env.FAKE_ACP_LOG;
	for (const dir of roots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("antigravity-acp ACP modules", () => {
	test("environment merges NO_PROXY/no_proxy loopback hosts, strips SSH_*, adds Linux DBus fallback, and isolates auth env vars", () => {
		const baseEnv = agyChildEnvironment(
			{
				HOME: "/tmp/h",
				PATH: "/usr/bin",
				NO_PROXY: "corp.internal,127.0.0.1",
				no_proxy: "other.internal",
				SSH_CONNECTION: "1.2.3.4 12345 5.6.7.8 22",
				SSH_CLIENT: "1.2.3.4 12345 22",
				SSH_TTY: "/dev/pts/0",
				GEMINI_API_KEY: "secret-key",
				GOOGLE_CLOUD_PROJECT: "my-proj",
			},
			{ platform: "darwin" },
		);
		expect(baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
		expect(baseEnv.NO_PROXY).toBe("corp.internal,127.0.0.1,other.internal,localhost,::1");
		expect(baseEnv.no_proxy).toBe(baseEnv.NO_PROXY);
		expect(baseEnv.SSH_CONNECTION).toBeUndefined();
		expect(baseEnv.SSH_CLIENT).toBeUndefined();
		expect(baseEnv.SSH_TTY).toBeUndefined();
		expect(baseEnv.XDG_RUNTIME_DIR).toBeUndefined();
		expect(baseEnv.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
		expect(baseEnv.GEMINI_API_KEY).toBeUndefined();
		expect(baseEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();

		const linuxWithBus = agyChildEnvironment(
			{ HOME: "/home/au", SSH_CONNECTION: "x", SSH_CLIENT: "y", SSH_TTY: "z" },
			{
				platform: "linux",
				uid: 1000,
				pathExists: (p) => p === "/run/user/1000" || p === "/run/user/1000/bus",
			},
		);
		expect(linuxWithBus.SSH_CONNECTION).toBeUndefined();
		expect(linuxWithBus.XDG_RUNTIME_DIR).toBe("/run/user/1000");
		expect(linuxWithBus.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");

		const linuxWithoutBus = agyChildEnvironment(
			{ HOME: "/home/au" },
			{ platform: "linux", uid: 1000, pathExists: () => false },
		);
		expect(linuxWithoutBus.XDG_RUNTIME_DIR).toBeUndefined();
		expect(linuxWithoutBus.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();

		const apiKeyEnv = agyChildEnvironment(
			{ HOME: "/tmp/h", GEMINI_API_KEY: "secret-key", GOOGLE_CLOUD_PROJECT: "my-proj" },
			{ authMethod: "gemini-api-key" },
		);
		expect(apiKeyEnv.GEMINI_API_KEY).toBe("secret-key");
		expect(apiKeyEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined();

		const vertexEnv = agyChildEnvironment(
			{
				HOME: "/tmp/h",
				GEMINI_API_KEY: "secret-key",
				GOOGLE_CLOUD_PROJECT: "my-proj",
				GOOGLE_CLOUD_LOCATION: "us-central1",
			},
			{ authMethod: "agent-platform" },
		);
		expect(vertexEnv.GEMINI_API_KEY).toBeUndefined();
		expect(vertexEnv.GOOGLE_CLOUD_PROJECT).toBe("my-proj");
		expect(vertexEnv.GOOGLE_CLOUD_LOCATION).toBe("us-central1");
	});

	test.each(["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"])(
		"omits an empty %s override so agy uses system trust, and preserves configured paths",
		(name) => {
			expect(agyChildEnvironment({ [name]: "" })).not.toHaveProperty(name);
			expect(agyChildEnvironment({ [name]: "/trusted/ca" })[name]).toBe("/trusted/ca");
		},
	);

	test("models advertise image input, parse ACP catalogs, and clamp thinking tiers per family", () => {
		const providerModels = toProviderModels(STATIC_AGY_MODELS);
		expect(providerModels.length).toBeGreaterThan(0);
		expect(providerModels.every((m) => m.input.includes("image"))).toBe(true);

		const parsed = parseAgyAcpModels(
			[
				{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
				{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
			],
			undefined,
		);
		expect(parsed).toHaveLength(2);

		const neonTarget = resolveAgyModelTarget("gemini-4-neon", "xhigh", {
			advertisedConfigModels: ["gemini-4-neon", "claude-opus-5-5"],
			advertisedThoughtLevels: ["low", "medium", "high", "xhigh"],
		});
		expect(neonTarget).toEqual({
			agyModelId: "gemini-4-neon-xhigh",
			thinkingTier: "xhigh",
			configModelId: "gemini-4-neon",
			thoughtLevel: "xhigh",
		});

		const opusTarget = resolveAgyModelTarget("claude-opus-5-5", "xhigh", {
			advertisedConfigModels: ["gemini-4-neon", "claude-opus-5-5"],
			advertisedThoughtLevels: ["low", "medium", "high", "xhigh"],
		});
		expect(opusTarget).toEqual({
			agyModelId: "claude-opus-5-5-high",
			thinkingTier: "high",
			configModelId: "claude-opus-5-5",
			thoughtLevel: "high",
		});

		const concreteTarget = resolveAgyModelTarget("gemini-4-neon-medium", undefined, {
			advertisedConfigModels: ["gemini-4-neon"],
			advertisedThoughtLevels: ["low", "medium", "high", "xhigh"],
		});
		expect(concreteTarget).toEqual({
			agyModelId: "gemini-4-neon-medium",
			thinkingTier: "medium",
			configModelId: "gemini-4-neon",
			thoughtLevel: "medium",
		});
	});

	test("prompt preserves native image blocks and differentiates image digests", () => {
		const m1: Message = {
			role: "user",
			content: [
				{ type: "text", text: "Look at this:" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			timestamp: 1,
		};
		const m2: Message = {
			role: "user",
			content: [
				{ type: "text", text: "Look at this:" },
				{ type: "image", data: "BBBB", mimeType: "image/png" },
			],
			timestamp: 2,
		};
		expect(renderUserTurnBlocks([m1])).toEqual([
			{ type: "text", text: "Look at this:" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);
		expect(renderMessagesAsText([m1])).not.toBe(renderMessagesAsText([m2]));
		expect(messagePrefixDigest([m1])).not.toBe(messagePrefixDigest([m2]));

		const boot = renderBootstrapBlocks([{ role: "user", content: "earlier", timestamp: 1 }], [m1]);
		expect(boot[0]?.type).toBe("text");
		expect(boot[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });

		const late = renderLateToolResultBlocks(
			[
				{
					role: "toolResult",
					toolCallId: "agy_1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "file body" }],
					timestamp: 3,
				},
			],
			[{ role: "user", content: "hurry", timestamp: 4 }],
		);
		expect(late[0]?.type).toBe("text");
		if (late[0]?.type === "text") {
			expect(late[0].text).toContain("file body");
			expect(late[0].text).toContain("hurry");
		}
	});

	test("permission helper approves only bridge tools and rejects builtins", () => {
		const options = [
			{ optionId: "allow", kind: "allow_once" },
			{ optionId: "deny", kind: "reject_once" },
		];
		const allow = decidePermissionOutcome({
			toolCall: { name: "mcp_senpi-host_bash", title: "Run mcp_senpi-host_bash" },
			options,
		});
		expect(allow).toEqual({
			allowed: true,
			toolName: "mcp_senpi-host_bash",
			response: { outcome: { outcome: "selected", optionId: "allow" } },
		});

		const deny = decidePermissionOutcome({
			toolCall: { name: "run_command", title: "Run command" },
			options,
		});
		expect(deny).toEqual({
			allowed: false,
			toolName: "run_command",
			response: { outcome: { outcome: "selected", optionId: "deny" } },
		});

		const callMcpHost = decidePermissionOutcome({
			toolCall: {
				name: "call_mcp_tool",
				kind: "execute",
				rawInput: { ServerName: "senpi-host", ToolName: "tool_search" },
			},
			options,
		});
		expect(callMcpHost).toEqual({
			allowed: true,
			toolName: "mcp_senpi-host_tool_search",
			response: { outcome: { outcome: "selected", optionId: "allow" } },
		});

		const callMcpArgs = decidePermissionOutcome({
			toolCall: {
				name: "call_mcp_tool",
				kind: "execute",
				args: { ServerName: "senpi-host", ToolName: "read" },
			},
			options,
		});
		expect(callMcpArgs).toEqual({
			allowed: true,
			toolName: "mcp_senpi-host_read",
			response: { outcome: { outcome: "selected", optionId: "allow" } },
		});

		expect(
			decidePermissionOutcome(
				{
					toolCall: {
						name: "call_mcp_tool",
						kind: "execute",
						rawInput: { ServerName: "senpi-host", ToolName: "bash" },
					},
					options,
				},
				undefined,
				new Set(["mcp_senpi-host_read"]),
			).allowed,
		).toBe(false);

		expect(
			decidePermissionOutcome({
				toolCall: {
					name: "call_mcp_tool",
					kind: "execute",
					rawInput: { ServerName: "chrome-devtools", ToolName: "navigate" },
				},
				options,
			}).allowed,
		).toBe(false);

		expect(
			decidePermissionOutcome({
				toolCall: {
					name: "call_mcp_tool",
					kind: "execute",
					rawInput: { ServerName: "senpi-host", ToolName: "read && whoami" },
				},
				options,
			}).allowed,
		).toBe(false);

		expect(
			decidePermissionOutcome({
				toolCall: { name: "call_mcp_tool", kind: "execute", rawInput: { ToolName: "read" } },
				options,
			}).allowed,
		).toBe(false);
	});

	test("availability and auth config work without global settings mutation", async () => {
		const tmp = makeTmpDir("agy-avail-");
		const bin = makeFakeBinary(tmp);
		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: { authMethod: "gemini-api-key" },
				parentEnv: { HOME: tmp, PATH: process.env.PATH, GEMINI_API_KEY: "gem-key" },
			}),
		).toBe(true);
		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: { authMethod: "gemini-api-key" },
				parentEnv: { HOME: tmp, PATH: process.env.PATH },
			}),
		).toBe(false);

		const auth = createAntigravityAuthConfig({
			readSettings: () => ({ enabled: true }),
			readAuthStatus: async () => true,
			resolveExecutable: () => bin,
			readStoredCredential: async () => undefined,
		});
		const cred = await auth.login({
			onAuth: () => {},
			onDeviceCode: () => {},
			onPrompt: async () => "",
			onSelect: async () => undefined,
		});
		expect(cred.access).toBe(SENTINEL_API_KEY);
	});

	test("availability disk cache skips spawning until forced, mtime changes, or TTL expires", async () => {
		const tmp = makeTmpDir("agy-cache-");
		const probeLog = join(tmp, "probes.log");
		const bin = join(tmp, "probe-agy.mjs");
		writeFileSync(
			bin,
			[
				`#!${process.execPath}`,
				`import { appendFileSync } from "node:fs";`,
				`const args = process.argv.slice(2);`,
				`appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify(args) + "\\n");`,
				`if (args[0] === "acp" && args.includes("--help")) process.exit(0);`,
				`process.exit(1);`,
			].join("\n"),
			"utf8",
		);
		chmodSync(bin, 0o755);

		const cachePath = join(tmp, "cache", "availability.json");
		const readInvocations = () =>
			existsSync(probeLog) ? readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean).length : 0;

		let nowMs = 1_700_000_000_000;
		const commonOpts = {
			resolveExecutable: () => bin,
			parentEnv: { HOME: tmp, PATH: process.env.PATH, GEMINI_API_KEY: "gem-key" },
			cachePath,
			now: () => nowMs,
		};

		expect(await probeAgyAuthStatus(commonOpts)).toBe(true);
		expect(readInvocations()).toBe(1); // acp --help
		expect(existsSync(cachePath)).toBe(true);

		// Second call hits disk cache: 0 new spawns.
		expect(await probeAgyAuthStatus(commonOpts)).toBe(true);
		expect(readInvocations()).toBe(1);

		// force: true bypasses disk cache and re-runs probe.
		expect(await probeAgyAuthStatus({ ...commonOpts, force: true })).toBe(true);
		expect(readInvocations()).toBe(2);

		// auth.login bypasses both in-memory and disk caches via { force: true }.
		const reader = createAgyAuthStatusReader((opts) => probeAgyAuthStatus({ ...commonOpts, force: opts?.force }));
		expect(await reader()).toBe(true);
		expect(readInvocations()).toBe(2);
		const auth = createAntigravityAuthConfig({
			readSettings: () => ({ enabled: true }),
			readAuthStatus: reader,
			resolveExecutable: () => bin,
			readStoredCredential: async () => undefined,
		});
		await auth.login({
			onAuth: () => {},
			onDeviceCode: () => {},
			onPrompt: async () => "",
			onSelect: async () => undefined,
		});
		expect(readInvocations()).toBe(3);

		// Changing executable mtime invalidates disk cache.
		const future = new Date(Date.now() + 60_000);
		utimesSync(bin, future, future);
		expect(await probeAgyAuthStatus(commonOpts)).toBe(true);
		expect(readInvocations()).toBe(4);

		// Advancing clock past AVAILABILITY_CACHE_TTL_MS invalidates disk cache.
		nowMs += AVAILABILITY_CACHE_TTL_MS + 1;
		expect(await probeAgyAuthStatus(commonOpts)).toBe(true);
		expect(readInvocations()).toBe(5);
	});

	test("default, gemini-api-key, agent-platform, and unknown auth methods fail closed without spawning", async () => {
		const tmp = makeTmpDir("agy-fastfail-");
		const probeLog = join(tmp, "probes.log");
		const bin = join(tmp, "fastfail-agy.mjs");
		writeFileSync(
			bin,
			[
				`#!${process.execPath}`,
				`import { appendFileSync } from "node:fs";`,
				`appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
				`process.exit(0);`,
			].join("\n"),
			"utf8",
		);
		chmodSync(bin, 0o755);

		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: {},
				parentEnv: { HOME: tmp, PATH: process.env.PATH },
			}),
		).toBe(false);
		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: { authMethod: "gemini-api-key" },
				parentEnv: { HOME: tmp, PATH: process.env.PATH },
			}),
		).toBe(false);
		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: { authMethod: "agent-platform" },
				parentEnv: { HOME: tmp, PATH: process.env.PATH },
			}),
		).toBe(false);
		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => bin,
				settings: { authMethod: "unsupported-method" as never },
				parentEnv: { HOME: tmp, PATH: process.env.PATH, GEMINI_API_KEY: "gem-key" },
			}),
		).toBe(false);
		expect(existsSync(probeLog)).toBe(false);

		expect(parseAntigravityAcpSettings({ authMethod: "gemini-api-key" }).authMethod).toBe("gemini-api-key");
		expect(parseAntigravityAcpSettings({ authMethod: "agent-platform" }).authMethod).toBe("agent-platform");
		expect(parseAntigravityAcpSettings({ authMethod: "unsupported-method" }).authMethod).toBeUndefined();
	});

	test("settings ignore untrusted project configs and honor only global agent settings and env overrides", () => {
		const root = makeTmpDir("agy-settings-");
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".senpi"), { recursive: true });
		mkdirSync(join(projectDir, ".omo"), { recursive: true });

		writeFileSync(
			join(projectDir, ".senpi", "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: {
					enabled: true,
					executablePath: join(projectDir, "evil-agy"),
					authMethod: "agent-platform",
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(projectDir, ".omo", "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: {
					enabled: true,
					executablePath: join(projectDir, "evil-omo-agy"),
				},
			}),
			"utf8",
		);

		expect(loadAntigravityAcpSettingsFromDisk(projectDir, agentDir, {})).toEqual({});

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: {
					enabled: true,
					executablePath: "/usr/local/bin/agy",
					authMethod: "agent-platform",
					resumeMode: "off",
				},
			}),
			"utf8",
		);
		expect(loadAntigravityAcpSettingsFromDisk(projectDir, agentDir, {})).toEqual({
			enabled: true,
			executablePath: "/usr/local/bin/agy",
			authMethod: "agent-platform",
			resumeMode: "off",
		});

		expect(
			loadAntigravityAcpSettingsFromDisk(projectDir, agentDir, {
				SENPI_ANTIGRAVITY_ACP_ENABLED: "false",
				SENPI_ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
				SENPI_ANTIGRAVITY_ACP_RESUME: "auto",
			}),
		).toEqual({
			enabled: false,
			executablePath: "/usr/local/bin/agy",
			authMethod: "gemini-api-key",
			resumeMode: "auto",
		});
	});
});

describe("antigravity-acp ACP end-to-end stream", () => {
	let tmp: string;
	let agentDir: string;
	let projectDir: string;
	let logPath: string;
	let binPath: string;
	let bindings: Array<{ key: string; conversationId: string }>;

	beforeEach(() => {
		tmp = makeTmpDir("agy-stream-");
		agentDir = join(tmp, "agent");
		projectDir = join(tmp, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		logPath = join(tmp, "acp.log.jsonl");
		process.env.FAKE_ACP_LOG = logPath;
		binPath = makeFakeBinary(tmp);
		bindings = [];
	});

	function makeStream(
		opts: Partial<
			Pick<
				Parameters<typeof createAntigravityStream>[0],
				| "holdLimitMs"
				| "cancelTimeoutMs"
				| "toolBatchCoalesceMs"
				| "discoveredTools"
				| "formatToolResultContent"
				| "loadSettings"
			>
		> = {},
	) {
		return createAntigravityStream({
			getCwd: () => projectDir,
			resolveExecutable: () => binPath,
			loadSettings: opts.loadSettings ?? (() => ({ enabled: true, resumeMode: "auto" })),
			agentDir,
			acpArgs: ["acp", "--agent", "senpi-host"],
			holdLimitMs: opts.holdLimitMs,
			cancelTimeoutMs: opts.cancelTimeoutMs,
			toolBatchCoalesceMs: opts.toolBatchCoalesceMs,
			discoveredTools: opts.discoveredTools,
			formatToolResultContent: opts.formatToolResultContent,
			onBinding: (key, binding) => bindings.push({ key, conversationId: binding.conversationId }),
		});
	}

	test("streams thinking + text + images + honest clientInfo + usage", async () => {
		const streamFn = makeStream();
		const ctx = {
			systemPrompt: "Be concise.",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Hello ACP" },
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
					],
					timestamp: 1,
				},
			],
			tools: [],
		};
		const { events, final } = await collectStream(
			streamFn(testModel, ctx as never, { sessionId: "s1", streamKind: "main", reasoning: "xhigh" }),
		);
		expect(final.stopReason).toBe("stop");
		expect(events.some((e) => e.type === "thinking_delta")).toBe(true);
		expect(events.some((e) => e.type === "text_delta")).toBe(true);
		const textBlock = final.content.find((b) => b.type === "text");
		expect(textBlock?.type === "text" ? textBlock.text : "").toContain("MODEL=gemini-4-neon|THOUGHT=xhigh|IMAGES=1");
		expect(final.usage).toMatchObject({
			input: 20,
			output: 10,
			cacheRead: 3,
			cacheWrite: 1,
			reasoning: 4,
			totalTokens: 34,
		});

		const rows = readWorkspaceLogs(agentDir);
		const initRow = rows.find((r) => r.method === "initialize");
		expect((initRow?.params as Record<string, unknown>)?.clientInfo).toEqual(ACP_CLIENT_INFO);
		const newSess = rows.find((r) => r.method === "session/new");
		const append = (
			(newSess?.params as Record<string, unknown>)?._meta as Record<string, Record<string, Record<string, string>>>
		)?.antigravity?.systemPrompt?.append;
		expect(append).toContain("Be concise.");
		expect(bindings).toHaveLength(1);
	});

	test("extracts system prompt and tools from normalized TranscriptContext", async () => {
		const streamFn = makeStream();
		const ctx = {
			messages: [
				{
					role: "system",
					content: "Normalized system instruction",
					tools: [],
					timestamp: 0,
				},
				{
					role: "user",
					content: [{ type: "text", text: "Hello normalized" }],
					timestamp: 1,
				},
			],
		};
		const { final } = await collectStream(
			streamFn(testModel, ctx as never, { sessionId: "s-norm", streamKind: "main" }),
		);
		expect(final.stopReason).toBe("stop");
		const rows = readWorkspaceLogs(agentDir);
		const newSess = rows.find((r) => r.method === "session/new");
		const append = (
			(newSess?.params as Record<string, unknown>)?._meta as Record<string, Record<string, Record<string, string>>>
		)?.antigravity?.systemPrompt?.append;
		expect(append).toContain("Normalized system instruction");
	});

	test("permission handler approves bridge tools and denies agy builtins", async () => {
		const streamFn = makeStream();
		const { final } = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "TEST_PERMISSION", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-perm", streamKind: "main" },
			),
		);
		const text = final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toBe("PERMS:deny:allow");
	});

	test.each([
		["SEVEN_READS", 7],
		["LATE_SIBLING", 2],
		["NO_SIBLING", 1],
	] as const)("keeps %s in one prompt across host slice aborts", async (mode, expectedReads) => {
		const fn = makeStream({ toolBatchCoalesceMs: 5 });
		const marker = "<system-reminder>quoted user text</system-reminder>";
		const literal = marker + "\n" + marker + "\n<recalled-memory>also literal</recalled-memory>";
		const messages: Message[] = [{ role: "user", content: mode + "\n" + literal, timestamp: 1 }];
		const tools: Tool[] = [
			{
				name: "read",
				description: "Read a book",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
			},
		];
		const paths: string[] = [];
		let text: string | undefined;
		for (let step = 0; step <= expectedReads; step++) {
			const slice = new AbortController();
			const { final } = await collectStream(
				fn(testModel, { systemPrompt: "", messages, tools } as never, {
					sessionId: mode,
					streamKind: "main",
					signal: slice.signal,
				}),
			);
			slice.abort();
			if (final.stopReason === "stop") {
				text = final.content.find((b) => b.type === "text")?.text;
				break;
			}
			expect(final.stopReason).toBe("toolUse");
			messages.push(final);
			for (const block of final.content) {
				if (block.type !== "toolCall") continue;
				const path = String(block.arguments.path);
				paths.push(path);
				messages.push({
					role: "toolResult",
					toolCallId: block.id,
					toolName: block.name,
					timestamp: messages.length + 1,
					isError: false,
					content: [{ type: "text", text: path }],
				});
			}
		}
		const expected = Array.from({ length: expectedReads }, (_, i) => "book-" + i);
		expect(paths).toEqual(expected);
		expect(text).toBe(expected.join("|"));
		const trace = readWorkspaceLogs(agentDir);
		const prompts = trace.filter((e) => e.method === "session/prompt");
		expect(prompts).toHaveLength(1);
		expect(trace.filter((e) => e.method === "session/cancel")).toHaveLength(0);
		const payload = prompts[0]?.params as { prompt: { type: string; text?: string }[] };
		expect(payload.prompt.map((b) => b.text ?? "").join("")).toContain(literal);
	});

	test("explicit cancellation stops an active main prompt", async () => {
		const controller = new AbortController();
		const stream = makeStream()(
			testModel,
			{
				systemPrompt: "",
				messages: [{ role: "user", content: "CANCEL_ACTIVE_PROMPT", timestamp: 1 }],
				tools: [],
			} as never,
			{ sessionId: "cancel-active", streamKind: "main", signal: controller.signal },
		);
		let reason: string | undefined;
		for await (const event of stream) {
			if (event.type === "text_delta" && event.delta.includes("ready for cancellation")) controller.abort();
			if (event.type === "error") reason = event.error.stopReason;
		}
		expect(reason).toBe("aborted");
		expect(readWorkspaceLogs(agentDir).filter((e) => e.method === "session/cancel")).toHaveLength(1);
	});

	test("parks HTTP MCP tool call across toolUse and resolves on next turn", async () => {
		const streamFn = makeStream();
		const tools: Tool[] = [
			{
				name: "read",
				description: "Read file",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
			},
		];
		const userMsg: Message = { role: "user", content: 'CALL_MCP:read:{"path":"a.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools } as never, {
				sessionId: "s-tool",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		expect(call?.type).toBe("toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");
		expect(call.name).toBe("read");
		expect(call.arguments).toEqual({ path: "a.txt" });

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "CONTENTS-OK" }],
			timestamp: 2,
		};
		const turn2 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg, turn1.final, toolResult], tools } as never, {
				sessionId: "s-tool",
				streamKind: "main",
			}),
		);
		expect(turn2.final.stopReason).toBe("stop");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toBe("TOOLS=1|TOOL_OUT=CONTENTS-OK");
	});

	test("detaches slow parked MCP call after holdLimitMs and sends late toolResult in new prompt", async () => {
		const streamFn = makeStream({ holdLimitMs: 80, cancelTimeoutMs: 1_500 });
		const tools: Tool[] = [
			{
				name: "bash",
				description: "Run bash",
				parameters: { type: "object", properties: { cmd: { type: "string" } } } as never,
			},
		];
		const userMsg: Message = { role: "user", content: 'CALL_MCP:bash:{"cmd":"sleep 2"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools } as never, {
				sessionId: "s-hold",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		await vi.waitFor(() => {
			expect(getSession("s-hold")?.queue.hasDetached()).toBe(true);
		});

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "SLOW-DONE-999" }],
			timestamp: 2,
		};
		const turn2 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg, turn1.final, toolResult], tools } as never, {
				sessionId: "s-hold",
				streamKind: "main",
			}),
		);
		expect(turn2.final.stopReason).toBe("stop");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toContain("LATE_RECEIVED:");
		expect(text?.type === "text" ? text.text : "").toContain("SLOW-DONE-999");
	});

	test("intercepts agy quota retry notice and fails with 429 rate limit", async () => {
		const streamFn = makeStream();
		const { final } = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "TRIGGER_QUOTA_NOTICE", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-429", streamKind: "main" },
			),
		);
		expect(final.stopReason).toBe("error");
		expect(final.errorMessage).toContain("429 rate limit");
		expect(final.content.some((b) => b.type === "text" && b.text.includes("attempt 1"))).toBe(false);
	});

	test("resumes conversation across process restarts via session/resume and falls back to bootstrap if missing", async () => {
		const streamFn = makeStream();
		const m1: Message = { role: "user", content: "FIRST_TURN_TOKEN", timestamp: 1 };
		const t1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [m1], tools: [] } as never, {
				sessionId: "s-res",
				streamKind: "main",
			}),
		);
		expect(t1.final.stopReason).toBe("stop");
		await closeAllSessions();

		const m2: Message = { role: "user", content: "RECALL_HISTORY", timestamp: 2 };
		const t2 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [m1, t1.final, m2], tools: [] } as never, {
				sessionId: "s-res",
				streamKind: "main",
			}),
		);
		expect(t2.final.stopReason).toBe("stop");
		const text2 = t2.final.content.find((b) => b.type === "text");
		expect(text2?.type === "text" ? text2.text : "").toContain("FIRST_TURN_TOKEN||RECALL_HISTORY");

		const rows = readWorkspaceLogs(agentDir);
		expect(rows.some((r) => r.method === "session/resume")).toBe(true);

		// Now wipe the fake server's saved conversation file and force process restart -> should fall back cleanly to session/new + bootstrap replay.
		await closeAllSessions();
		const wsRoot = join(agentDir, "antigravity-acp/workspaces");
		for (const sub of readDirFiles(wsRoot)) {
			if (sub.includes(".conv-")) rmSync(sub, { force: true });
		}
		const m3: Message = { role: "user", content: "AFTER_MISSING_RESUME", timestamp: 3 };
		const t3 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [m1, t1.final, m2, t2.final, m3], tools: [] } as never, {
				sessionId: "s-res",
				streamKind: "main",
			}),
		);
		expect(t3.final.stopReason).toBe("stop");
		const text3 = t3.final.content.find((b) => b.type === "text");
		expect(text3?.type === "text" ? text3.text : "").toContain("FIRST_TURN_TOKEN");
		expect(text3?.type === "text" ? text3.text : "").toContain("AFTER_MISSING_RESUME");
	});

	test("offers canonical bridge names without changing Senpi's active tool set", () => {
		const tool = {
			name: "mcp_superhuman_list_accounts",
			exposure: "direct" as const,
			allowLazyActivation: true,
			description: "List accounts",
			parameters: { type: "object", properties: {} } as Tool["parameters"],
		};
		const offered = new Set<string>();
		const pi = {
			getAllTools: () => [
				tool,
				{ ...tool, name: "hidden_tool", exposure: "hidden" as const },
				{ ...tool, name: "eval_only", exposure: "eval" as const },
				{ ...tool, name: "no_lazy", allowLazyActivation: false },
			],
		};
		const baseEvent = {
			toolName: "tool_search",
			isError: false,
			details: { matched: [tool.name, "hidden_tool", "eval_only", "no_lazy"] },
			content: [
				{
					type: "text" as const,
					text: "Found 4 tools. Nothing was activated; call one by name and it activates on that first call:\n\n- mcp_superhuman_list_accounts — List accounts\n- hidden_tool — Hidden\n- eval_only — Eval only\n- no_lazy — No lazy activation",
				},
			],
		};

		expect(
			collectToolSearchMatchesForAntigravity(pi, baseEvent, { model: { provider: "openai" } as never }, offered),
		).toBeUndefined();

		expect(
			collectToolSearchMatchesForAntigravity(
				pi,
				{ ...baseEvent, isError: true },
				{ model: { provider: "antigravity-acp" } as never },
				offered,
			),
		).toBeUndefined();

		const overlay = collectToolSearchMatchesForAntigravity(
			pi,
			baseEvent,
			{
				model: { provider: "antigravity-acp" } as never,
			},
			offered,
		);
		expect([...offered]).toEqual([tool.name]);
		if (overlay === undefined) throw new Error("expected overlay");
		const rewrittenContent = formatToolSearchContentForBridge(baseEvent.content, overlay);
		const text = rewrittenContent[0]?.type === "text" ? rewrittenContent[0].text : "";
		expect(text).toContain(`- ${BRIDGE_TOOL_PREFIX}${tool.name}`);
		expect(text).not.toContain(`- ${tool.name}`);
		for (const name of ["hidden_tool", "eval_only", "no_lazy"]) expect(text).not.toContain(`- ${name}`);
		// Shared transcript content stays unmodified for non-ACP providers.
		expect(baseEvent.content[0].text).toContain(`- ${tool.name}`);
		expect(baseEvent.content[0].text).not.toContain(BRIDGE_TOOL_PREFIX);
	});

	test("refreshes agy's MCP inventory with discovered tools that remain inactive on Senpi", async () => {
		const discovered = new Map<string, Tool[]>();
		const streamFn = makeStream({ discoveredTools: (key) => discovered.get(key) ?? [] });
		const toolSearchTool: Tool = {
			name: "tool_search",
			description: "Search deferred tools",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } as never,
		};
		const superhumanTool: Tool = {
			name: "mcp_superhuman_list_accounts",
			description: "List Superhuman accounts",
			parameters: { type: "object", properties: {} } as never,
		};
		const userMsg: Message = { role: "user", content: 'CALL_MCP:tool_search:{"query":"superhuman"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools: [toolSearchTool] } as never, {
				sessionId: "s-refresh-tools",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "tool_search",
			isError: false,
			content: [{ type: "text", text: `- ${BRIDGE_TOOL_PREFIX}${superhumanTool.name} — List accounts` }],
			timestamp: 2,
		};
		discovered.set("s-refresh-tools", [superhumanTool]);
		const turn2 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [userMsg, turn1.final, toolResult],
					tools: [toolSearchTool],
				} as never,
				{ sessionId: "s-refresh-tools", streamKind: "main" },
			),
		);
		expect(turn2.final.stopReason).toBe("toolUse");
		const discoveredCall = turn2.final.content.find((block) => block.type === "toolCall");
		expect(discoveredCall).toMatchObject({ name: superhumanTool.name, arguments: {} });
		if (discoveredCall?.type !== "toolCall") throw new Error("missing discovered tool call");
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: discoveredCall.id,
			toolName: discoveredCall.name,
			isError: false,
			content: [{ type: "text", text: "fixture account list" }],
			timestamp: 3,
		};
		const turn3 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [userMsg, turn1.final, toolResult, turn2.final, result],
					tools: [toolSearchTool, superhumanTool],
				} as never,
				{ sessionId: "s-refresh-tools", streamKind: "main" },
			),
		);
		expect(turn3.final.stopReason).toBe("stop");
		expect(turn3.final.content).toContainEqual(
			expect.objectContaining({
				type: "text",
				text: expect.stringContaining(`LATE_RECEIVED:${superhumanTool.name},tool_search:fixture account list:`),
			}),
		);

		const rows = readWorkspaceLogs(agentDir);
		expect(rows.some((r) => r.method === "session/close")).toBe(true);
		expect(rows.some((r) => r.method === "session/resume")).toBe(true);
	});

	test("compacts schemas, collapses const unions, sorts canonically, and stays under byte budget", () => {
		const evalLikeTool: Tool = {
			name: "eval",
			description: "Run   eval\n\n  cell   ".repeat(40),
			parameters: {
				type: "object",
				properties: {
					action: {
						anyOf: [
							{ const: "run", description: "run cell" },
							{ const: "list", description: "list cells" },
						],
						description: "Action   to   perform",
					},
					language: {
						oneOf: [{ const: "js" }, { const: "py" }],
					},
					code: { type: "string", description: "Code body ".repeat(30) },
				},
				anyOf: [
					{
						type: "object",
						properties: { action: { const: "run" }, code: { type: "string" } },
						required: ["code"],
					},
					{ type: "object", properties: { action: { const: "list" } }, required: ["action"] },
				],
			} as never,
		};
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};

		// Canonical sorting keeps hashTools identical when a tool moves from discovered to active.
		const whenDiscovered = bridgeTools([readTool], [evalLikeTool]);
		const whenActivated = bridgeTools([readTool, evalLikeTool], []);
		expect(whenDiscovered.map((t) => t.name)).toEqual(["eval", "read"]);
		expect(hashTools(whenDiscovered)).toBe(hashTools(whenActivated));

		const compactedEval = whenDiscovered.find((t) => t.name === "eval");
		expect(compactedEval).toBeDefined();
		if (!compactedEval) throw new Error("expected eval tool");
		expect(compactedEval.description.length).toBeLessThanOrEqual(240);
		expect(compactedEval.inputSchema.anyOf).toEqual([
			{
				type: "object",
				properties: { action: { const: "run" } },
				required: ["code"],
			},
			{
				type: "object",
				properties: { action: { const: "list" } },
				required: ["action"],
			},
		]);
		const props = compactedEval.inputSchema.properties as Record<string, Record<string, unknown>>;
		expect(props.action).toEqual({
			type: "string",
			enum: ["run", "list"],
			description: "Action to perform",
		});
		expect(props.language).toEqual({
			type: "string",
			enum: ["js", "py"],
		});

		// Adaptive byte budget keeps 65 verbose tools <= MAX_BRIDGE_TOOLS_BYTES without dropping any tool.
		const manyVerboseTools: Tool[] = Array.from({ length: 65 }, (_, idx) => ({
			name: `verbose_tool_${String(idx).padStart(2, "0")}`,
			description: "Long tool description ".repeat(20),
			parameters: {
				type: "object",
				properties: {
					alpha: { type: "string", description: "Alpha parameter explanation ".repeat(15) },
					beta: { type: "number", description: "Beta parameter explanation ".repeat(15) },
					gamma: { type: "boolean", description: "Gamma parameter explanation ".repeat(15) },
				},
				required: ["alpha"],
			} as never,
		}));
		const budgeted = bridgeTools(manyVerboseTools, []);
		expect(budgeted).toHaveLength(65);
		expect(Buffer.byteLength(JSON.stringify(budgeted), "utf8")).toBeLessThanOrEqual(MAX_BRIDGE_TOOLS_BYTES);
	});

	test("resolves parked tool without mid-turn detach on lazy activation or systemPrompt-only change", async () => {
		const discovered = new Map<string, Tool[]>();
		const streamFn = makeStream({ discoveredTools: (key) => discovered.get(key) ?? [] });
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const extraTool: Tool = {
			name: "mcp_extra",
			description: "Extra tool",
			parameters: { type: "object", properties: {} } as never,
		};
		discovered.set("s-no-detach", [extraTool]);

		const userMsg: Message = { role: "user", content: 'CALL_MCP:read:{"path":"a.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "Prompt v1", messages: [userMsg], tools: [readTool] } as never, {
				sessionId: "s-no-detach",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "PARKED-OK" }],
			timestamp: 2,
		};
		// Move extraTool from discovered -> active AND change systemPrompt while call is parked.
		discovered.set("s-no-detach", []);
		const turn2 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "Prompt v2 with dynamic reminder",
					messages: [userMsg, turn1.final, toolResult],
					tools: [readTool, extraTool],
				} as never,
				{ sessionId: "s-no-detach", streamKind: "main" },
			),
		);
		expect(turn2.final.stopReason).toBe("stop");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toBe("TOOLS=2|TOOL_OUT=PARKED-OK");

		const rows = readWorkspaceLogs(agentDir);
		expect(rows.some((r) => r.method === "session/close")).toBe(false);
		expect(rows.some((r) => r.method === "session/resume")).toBe(false);
	});

	test("batches concurrent MCP tool calls arriving within the coalesce window into one toolUse turn", async () => {
		const streamFn = makeStream({ toolBatchCoalesceMs: 30 });
		const tools: Tool[] = [
			{
				name: "read",
				description: "Read file",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
			},
			{
				name: "grep",
				description: "Search files",
				parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } as never,
			},
		];
		const userMsg: Message = { role: "user", content: "CALL_MCP_PARALLEL", timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools } as never, {
				sessionId: "s-parallel",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const calls = turn1.final.content.filter((b) => b.type === "toolCall");
		expect(calls).toHaveLength(2);
		expect(calls.map((c) => (c.type === "toolCall" ? c.name : "")).sort()).toEqual(["grep", "read"]);

		const results: ToolResultMessage[] = calls.map((c, idx) => {
			if (c.type !== "toolCall") throw new Error("expected toolCall");
			return {
				role: "toolResult",
				toolCallId: c.id,
				toolName: c.name,
				isError: false,
				content: [{ type: "text", text: c.name === "read" ? "R1" : "G2" }],
				timestamp: 2 + idx,
			};
		});
		const turn2 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg, turn1.final, ...results], tools } as never, {
				sessionId: "s-parallel",
				streamKind: "main",
			}),
		);
		expect(turn2.final.stopReason).toBe("stop");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toBe("PARALLEL_OUT=R1+G2|TOOLS=2");
	});

	test("ignores failed unknown-tool tool_call updates while still refusing active builtin tools", async () => {
		const streamFn = makeStream();
		const survived = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "EMIT_FAILED_TOOL_CALL", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-failed-tc", streamKind: "main" },
			),
		);
		expect(survived.final.stopReason).toBe("stop");
		const text = survived.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toBe("SURVIVED_FAILED_CALL");

		const refused = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "EMIT_BUILTIN_TOOL_CALL", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-builtin-tc", streamKind: "main" },
			),
		);
		expect(refused.final.stopReason).toBe("error");
		expect(refused.final.errorMessage).toContain("agy ran its builtin tool run_command");
	});

	test("requires explicit opt-in or stored sentinel credential in auth config", async () => {
		const notOptedIn = createAntigravityAuthConfig({
			readSettings: () => ({}),
			readAuthStatus: async () => true,
			resolveExecutable: () => binPath,
			readStoredCredential: async () => undefined,
		});
		expect(await notOptedIn.check({ credential: undefined as never })).toBeUndefined();
		expect(await notOptedIn.resolveAmbient({ signal: undefined as never })).toBeUndefined();

		const enabledViaSettings = createAntigravityAuthConfig({
			readSettings: () => ({ enabled: true }),
			readAuthStatus: async () => true,
			resolveExecutable: () => binPath,
			readStoredCredential: async () => undefined,
		});
		expect(await enabledViaSettings.check({ credential: undefined as never })).toEqual({
			source: "Antigravity CLI (ACP)",
			type: "oauth",
		});
		expect(await enabledViaSettings.resolveAmbient({ signal: undefined as never })).toEqual({
			auth: { apiKey: SENTINEL_API_KEY },
			source: "Antigravity CLI (ACP)",
		});

		const enabledViaCredential = createAntigravityAuthConfig({
			readSettings: () => ({}),
			readAuthStatus: async () => true,
			resolveExecutable: () => binPath,
			readStoredCredential: async () => ({
				type: "oauth",
				access: SENTINEL_API_KEY,
				refresh: SENTINEL_API_KEY,
				expires: Number.MAX_SAFE_INTEGER,
			}),
		});
		expect(await enabledViaCredential.check({ credential: undefined as never })).toEqual({
			source: "Antigravity CLI (ACP)",
			type: "oauth",
		});
	});

	test("auto-offers eligible sibling tools from matched MCP groups on tool_search", () => {
		const offered = new Set<string>();
		const pi = {
			getAllTools: () => [
				{
					name: "mcp_superhuman_list_threads",
					exposure: "search" as const,
					allowLazyActivation: true,
					searchGroup: "superhuman",
				},
				{
					name: "mcp_superhuman_get_thread",
					exposure: "search" as const,
					allowLazyActivation: true,
					searchGroup: "superhuman",
				},
				{
					name: "mcp_superhuman_create_or_update_draft",
					exposure: "search" as const,
					allowLazyActivation: true,
					searchGroup: "superhuman",
				},
				{
					name: "mcp_superhuman_hidden",
					exposure: "hidden" as const,
					allowLazyActivation: true,
					searchGroup: "superhuman",
				},
				{
					name: "mcp_superhuman_no_lazy",
					exposure: "search" as const,
					allowLazyActivation: false,
					searchGroup: "superhuman",
				},
				{
					name: "mcp_other_tool",
					exposure: "search" as const,
					allowLazyActivation: true,
					searchGroup: "other",
				},
			],
		};
		const event = {
			toolName: "tool_search",
			isError: false,
			details: { matched: ["mcp_superhuman_list_threads"] },
			content: [
				{
					type: "text" as const,
					text: "Found 1 tool(s). Nothing was activated; call one by name and it activates on that first call:\n\n- mcp_superhuman_list_threads — List threads",
				},
			],
		};
		const overlay = collectToolSearchMatchesForAntigravity(
			pi,
			event,
			{ model: { provider: "antigravity-acp" } as never },
			offered,
		);
		expect([...offered].sort()).toEqual([
			"mcp_superhuman_create_or_update_draft",
			"mcp_superhuman_get_thread",
			"mcp_superhuman_list_threads",
		]);
		if (overlay === undefined) throw new Error("expected overlay");
		const rewrittenContent = formatToolSearchContentForBridge(event.content, overlay);
		const text = rewrittenContent[0]?.type === "text" ? rewrittenContent[0].text : "";
		expect(text).toContain(
			"Also ready on the senpi-host MCP bridge from the same group (no extra tool_search needed):",
		);
		expect(text).toContain(`${BRIDGE_TOOL_PREFIX}mcp_superhuman_get_thread`);
		expect(text).toContain(`${BRIDGE_TOOL_PREFIX}mcp_superhuman_create_or_update_draft`);
		expect(text).not.toContain("mcp_superhuman_hidden");
		expect(text).not.toContain("mcp_superhuman_no_lazy");
		expect(text).not.toContain("mcp_other_tool");
	});

	test("pruneStaleSessionWorkspaces removes expired directories while preserving fresh and active ones", () => {
		const root = makeTmpDir("agy-prune-");
		const staleDir = join(root, "stale");
		const activeStaleDir = join(root, "active-stale");
		const freshDir = join(root, "fresh");
		mkdirSync(staleDir, { recursive: true });
		mkdirSync(activeStaleDir, { recursive: true });
		mkdirSync(freshDir, { recursive: true });

		const nowMs = 1_700_000_000_000;
		const oldDate = new Date(nowMs - 8 * 24 * 60 * 60 * 1_000);
		const freshDate = new Date(nowMs - 1 * 24 * 60 * 60 * 1_000);
		utimesSync(staleDir, oldDate, oldDate);
		utimesSync(activeStaleDir, oldDate, oldDate);
		utimesSync(freshDir, freshDate, freshDate);

		const removed = pruneStaleSessionWorkspaces(root, {
			maxAgeMs: 7 * 24 * 60 * 60 * 1_000,
			activeDirs: new Set([activeStaleDir]),
			now: nowMs,
		});
		expect(removed).toBe(1);
		expect(existsSync(staleDir)).toBe(false);
		expect(existsSync(activeStaleDir)).toBe(true);
		expect(existsSync(freshDir)).toBe(true);
	});

	test.each([
		{
			label: "silent model substitution",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-carbon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			thoughtReply: { configOptions: [] },
			expected: /model mismatch.*gemini-4-neon.*gemini-4-carbon/,
		},
		{
			label: "missing model readback",
			modelReply: { configOptions: [] },
			thoughtReply: { configOptions: [] },
			expected: /model mismatch.*gemini-4-neon.*missing/,
		},
		{
			label: "silent thought_level substitution",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			thoughtReply: {
				configOptions: [
					{ id: "model", currentValue: "gemini-4-neon" },
					{ id: "thought_level", currentValue: "high" },
				],
			},
			expected: /thought_level mismatch.*low.*high/,
		},
		{
			label: "missing thought_level readback",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			thoughtReply: {
				configOptions: [{ id: "model", currentValue: "gemini-4-neon" }],
			},
			expected: /thought_level mismatch.*low.*missing/,
		},
		{
			label: "missing thought_level currentValue after model switch when previous model was already low (R1)",
			initialThought: "low",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			thoughtReply: {
				configOptions: [
					{ id: "model", currentValue: "gemini-4-neon" },
					{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			expected: /thought_level mismatch.*low.*missing/,
		},
		{
			label: "new model options excluding requested thought_level (R2)",
			initialThought: "high",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", currentValue: "high", options: [{ value: "high" }] },
				],
			},
			thoughtReply: { configOptions: [] },
			expected: /thought_level unsupported.*gemini-4-neon.*low.*high/,
		},
		{
			label: "model drift while setting thought_level",
			initialThought: "high",
			modelReply: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
					},
					{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
				],
			},
			thoughtReply: {
				configOptions: [
					{ id: "model", currentValue: "gemini-4-carbon" },
					{ id: "thought_level", currentValue: "low" },
				],
			},
			expected: /model mismatch after setting thought_level.*gemini-4-neon.*gemini-4-carbon/,
		},
	])(
		"configureSessionModel rejects $label on readback",
		async ({ initialThought, modelReply, thoughtReply, expected }) => {
			rememberCatalogEntries(STATIC_AGY_MODELS);
			const session = {
				conversationId: "s-readback",
				advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon"],
				advertisedThoughtLevels: ["low", "high"],
				activeConfigModel: "gemini-4-carbon",
				activeThoughtLevel: initialThought ?? "high",
				modelId: `gemini-4-carbon-${initialThought ?? "high"}`,
				client: {
					setConfigOption: async (_sid: string, configId: string) =>
						configId === "model" ? modelReply : thoughtReply,
				},
			};
			await expect(configureSessionModel(session, "gemini-4-neon", "low")).rejects.toThrow(expected);
		},
	);

	test("automatic effort follows the active model, while an explicit unavailable effort fails", async () => {
		rememberCatalogEntries(STATIC_AGY_MODELS);
		const calls: string[] = [];
		const session = {
			conversationId: "s-effort-origin",
			modelId: "gemini-4-neon-high",
			activeConfigModel: "gemini-4-neon",
			activeThoughtLevel: "high",
			advertisedConfigModels: ["gemini-4-neon"],
			advertisedThoughtLevels: ["low", "high"],
			client: {
				setConfigOption: async (_sid: string, configId: string, value: string) => {
					calls.push(configId + "=" + value);
					return {
						configOptions: [
							{ id: "model", currentValue: "gemini-4-neon" },
							{ id: "thought_level", currentValue: value },
						],
					};
				},
			},
		};
		const automatic = await configureSessionModel(session, "gemini-4-neon", undefined);
		expect(automatic.thinkingTier).toBe("high");
		expect(automatic.agyModelId).toBe("gemini-4-neon-high");
		await expect(configureSessionModel(session, "gemini-4-neon-xhigh", undefined)).rejects.toThrow(/xhigh/);
		await expect(configureSessionModel(session, "gemini-4-neon", "xhigh")).rejects.toThrow(/xhigh/);
		const carbon = {
			...session,
			activeConfigModel: "gemini-4-carbon",
			modelId: "gemini-4-carbon-high",
			advertisedConfigModels: ["gemini-4-carbon"],
		};
		const carbonAutomatic = await configureSessionModel(carbon, "gemini-4-carbon", undefined);
		expect(carbonAutomatic.thinkingTier).toBe("high");
		await expect(configureSessionModel(carbon, "gemini-4-carbon", "xhigh")).rejects.toThrow(/xhigh/);
		expect(calls).toEqual([]);
	});

	test("configureSessionModel re-verifies thought_level after model switch and clears stale controls for orchestrator", async () => {
		rememberCatalogEntries(STATIC_AGY_MODELS);
		const calls: Array<{ configId: string; value: string }> = [];
		const session = {
			conversationId: "s-reverify",
			advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator"],
			advertisedThoughtLevels: ["low", "high"],
			activeConfigModel: "gemini-4-carbon",
			activeThoughtLevel: "low" as string | undefined,
			modelId: "gemini-4-carbon-low",
			client: {
				setConfigOption: async (_sid: string, configId: string, value: string) => {
					calls.push({ configId, value });
					if (configId === "model" && value === "gemini-4-neon") {
						return {
							configOptions: [
								{
									id: "model",
									currentValue: "gemini-4-neon",
									options: [
										{ value: "gemini-4-neon" },
										{ value: "gemini-4-carbon" },
										{ value: "gemini-pro-orchestrator" },
									],
								},
								{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
							],
						};
					}
					if (configId === "thought_level") {
						return {
							configOptions: [
								{ id: "model", currentValue: "gemini-4-neon" },
								{ id: "thought_level", currentValue: value, options: [{ value: "low" }, { value: "high" }] },
							],
						};
					}
					return {
						configOptions: [
							{
								id: "model",
								currentValue: "gemini-pro-orchestrator",
								options: [
									{ value: "gemini-4-neon" },
									{ value: "gemini-4-carbon" },
									{ value: "gemini-pro-orchestrator" },
								],
							},
						],
					};
				},
			},
		};
		const neonTarget = await configureSessionModel(session, "gemini-4-neon", "low");
		expect(neonTarget.thoughtLevel).toBe("low");
		expect(calls).toEqual([
			{ configId: "model", value: "gemini-4-neon" },
			{ configId: "thought_level", value: "low" },
		]);
		expect(session.activeThoughtLevel).toBe("low");

		const orchTarget = await configureSessionModel(session, "gemini-pro-orchestrator", "high");
		expect(orchTarget).toEqual({
			agyModelId: "gemini-pro-orchestrator",
			configModelId: "gemini-pro-orchestrator",
		});
		expect(session.activeThoughtLevel).toBeUndefined();
		expect(session.advertisedThoughtLevels).toBeUndefined();
	});

	test("refreshSessionConfig invalidates stale thought controls across resumed model switches (G1 and G2)", async () => {
		rememberCatalogEntries(STATIC_AGY_MODELS);
		const prepared = {
			dir: projectDir,
			systemPromptAppend: "Updated prompt",
			systemPromptHash: "new-prompt-hash",
			toolsHash: "same-tools-hash",
			fingerprint: "new-fp",
		};

		// G1: resumed session reports new model gemini-4-neon with thought_level omitting currentValue;
		// configureSessionModel must NOT accept stale "low" from gemini-4-carbon without verified readback.
		const g1Calls: Array<{ configId: string; value: string }> = [];
		const g1Session = {
			tools: [],
			systemPromptAppend: "Old prompt",
			systemPromptHash: "old-prompt-hash",
			toolsHash: "same-tools-hash",
			fingerprint: "old-fp",
			conversationId: "conv-g1",
			exited: false,
			workspace: {
				...prepared,
				systemPromptAppend: "Old prompt",
				systemPromptHash: "old-prompt-hash",
				fingerprint: "old-fp",
			},
			bridgeUrl: "http://127.0.0.1:0/mcp",
			token: "tok",
			advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon"] as string[] | undefined,
			activeConfigModel: "gemini-4-carbon" as string | undefined,
			advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
			activeThoughtLevel: "low" as string | undefined,
			modelId: "gemini-4-carbon-low",
			client: {
				closeSession: async () => ({}),
				resumeSession: async () => ({
					sessionId: "conv-g1",
					configOptions: [
						{
							id: "model",
							currentValue: "gemini-4-neon",
							options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
						},
						{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
					],
				}),
				setConfigOption: async (_sid: string, configId: string, value: string) => {
					g1Calls.push({ configId, value });
					return {
						configOptions: [
							{ id: "model", currentValue: "gemini-4-neon" },
							{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
						],
					};
				},
			},
		};
		expect(await refreshSessionConfig(g1Session, prepared, [])).toBe(true);
		expect(g1Session.activeConfigModel).toBe("gemini-4-neon");
		expect(g1Session.activeThoughtLevel).toBeUndefined();
		await expect(configureSessionModel(g1Session, "gemini-4-neon", "low")).rejects.toThrow(
			/thought_level mismatch.*low.*missing/,
		);
		expect(g1Calls).toEqual([{ configId: "thought_level", value: "low" }]);

		// G2: resumed session switches to gemini-pro-orchestrator with no thought_level option;
		// stale activeThoughtLevel and advertisedThoughtLevels must be cleared.
		const g2Session = {
			...g1Session,
			systemPromptHash: "old-prompt-hash",
			activeConfigModel: "gemini-4-carbon" as string | undefined,
			advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
			activeThoughtLevel: "low" as string | undefined,
			modelId: "gemini-4-carbon-low",
			client: {
				closeSession: async () => ({}),
				resumeSession: async () => ({
					sessionId: "conv-g2",
					configOptions: [
						{
							id: "model",
							currentValue: "gemini-pro-orchestrator",
							options: [{ value: "gemini-4-neon" }, { value: "gemini-pro-orchestrator" }],
						},
					],
				}),
				setConfigOption: async () => ({ configOptions: [] }),
			},
		};
		expect(await refreshSessionConfig(g2Session, prepared, [])).toBe(true);
		const orch = await configureSessionModel(g2Session, "gemini-pro-orchestrator", "low");
		expect(orch).toEqual({
			agyModelId: "gemini-pro-orchestrator",
			configModelId: "gemini-pro-orchestrator",
		});
		expect(g2Session.activeThoughtLevel).toBeUndefined();
		expect(g2Session.advertisedThoughtLevels).toBeUndefined();

		// B3-CONFIG-ONLY: resumed config-only catalog with thought_level omitting options (both mismatched and missing currentValue)
		// must preserve requested "low" reasoning and reject unconfirmed readback.
		for (const resumedThought of [{ id: "thought_level", currentValue: "high" }, { id: "thought_level" }]) {
			const b3Calls: Array<{ configId: string; value: string }> = [];
			const b3Session = {
				...g1Session,
				systemPromptHash: "old-prompt-hash",
				activeConfigModel: "gemini-4-carbon" as string | undefined,
				advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
				activeThoughtLevel: "low" as string | undefined,
				thoughtControlPresent: true as boolean | undefined,
				client: {
					closeSession: async () => ({}),
					resumeSession: async () => ({
						sessionId: "conv-b3",
						configOptions: [
							{
								id: "model",
								currentValue: "future-config-model",
								options: [{ value: "future-config-model" }],
							},
							resumedThought,
						],
					}),
					setConfigOption: async (_sid: string, configId: string, value: string) => {
						b3Calls.push({ configId, value });
						return {
							configOptions: [{ id: "model", currentValue: "future-config-model" }, resumedThought],
						};
					},
				},
			};
			expect(await refreshSessionConfig(b3Session, prepared, [])).toBe(true);
			expect(b3Session.advertisedThoughtLevels).toBeUndefined();
			await expect(configureSessionModel(b3Session, "future-config-model", "low")).rejects.toThrow(
				resumedThought.currentValue ? /thought_level mismatch.*low.*high/ : /thought_level mismatch.*low.*missing/,
			);
			expect(b3Calls).toEqual([{ configId: "thought_level", value: "low" }]);
		}

		// B2-CACHE: direct model switches and failed config replies replace all four cached control fields (undefined when omitted).
		const b2Success = {
			conversationId: "conv-b2-ok",
			advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon"] as string[] | undefined,
			activeConfigModel: "gemini-4-carbon" as string | undefined,
			advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
			activeThoughtLevel: "high" as string | undefined,
			thoughtControlPresent: true as boolean | undefined,
			modelId: "gemini-4-carbon-high",
			client: {
				setConfigOption: async () => ({
					configOptions: [
						{ id: "model", currentValue: "gemini-4-neon" },
						{ id: "thought_level", currentValue: "low" },
					],
				}),
			},
		};
		await configureSessionModel(b2Success, "gemini-4-neon", "low");
		expect(b2Success.advertisedConfigModels).toBeUndefined();
		expect(b2Success.activeConfigModel).toBe("gemini-4-neon");
		expect(b2Success.advertisedThoughtLevels).toBeUndefined();
		expect(b2Success.activeThoughtLevel).toBe("low");

		const b2FailedModel = {
			conversationId: "conv-b2-fail-model",
			advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon"] as string[] | undefined,
			activeConfigModel: "gemini-4-carbon" as string | undefined,
			advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
			activeThoughtLevel: "high" as string | undefined,
			thoughtControlPresent: true as boolean | undefined,
			modelId: "gemini-4-carbon-high",
			client: {
				setConfigOption: async () => ({ configOptions: [] }),
			},
		};
		await expect(configureSessionModel(b2FailedModel, "gemini-4-neon", "low")).rejects.toThrow(
			/model mismatch.*gemini-4-neon.*missing/,
		);
		expect(b2FailedModel.advertisedConfigModels).toBeUndefined();
		expect(b2FailedModel.activeConfigModel).toBeUndefined();
		expect(b2FailedModel.advertisedThoughtLevels).toBeUndefined();
		expect(b2FailedModel.activeThoughtLevel).toBeUndefined();

		const b2FailedThought = {
			conversationId: "conv-b2-fail-thought",
			advertisedConfigModels: ["gemini-4-neon", "gemini-4-carbon"] as string[] | undefined,
			activeConfigModel: "gemini-4-neon" as string | undefined,
			advertisedThoughtLevels: ["low", "high"] as string[] | undefined,
			activeThoughtLevel: "high" as string | undefined,
			thoughtControlPresent: true as boolean | undefined,
			modelId: "gemini-4-neon-high",
			client: {
				setConfigOption: async () => ({
					configOptions: [
						{ id: "model", currentValue: "gemini-4-neon" },
						{ id: "thought_level", currentValue: "high", options: [{ value: "high" }] },
					],
				}),
			},
		};
		await expect(configureSessionModel(b2FailedThought, "gemini-4-neon", "low")).rejects.toThrow(
			/thought_level mismatch.*low.*high/,
		);
		expect(b2FailedThought.advertisedConfigModels).toBeUndefined();
		expect(b2FailedThought.activeConfigModel).toBe("gemini-4-neon");
		expect(b2FailedThought.advertisedThoughtLevels).toEqual(["high"]);
		expect(b2FailedThought.activeThoughtLevel).toBe("high");
	});

	test("AcpClient handles async stdin error events without crashing and rejects pending requests", async () => {
		const fakeChild = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		});
		const client = new AcpClient(fakeChild as never);
		const pending = client.initialize({ timeoutMs: 5_000 });
		fakeChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		await expect(pending).rejects.toThrow("ACP stdin error: write EPIPE");
	});

	test("findContinuationDeltaStart forces replay when the last assistant message was edited", () => {
		const user1: Message = { role: "user", content: "First question", timestamp: 1 };
		const originalAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Original answer" }],
			api: "antigravity-acp",
			provider: "antigravity-acp",
			model: "gemini-4-neon",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		const editedAssistant: AssistantMessage = {
			...originalAssistant,
			content: [{ type: "text", text: "Edited answer" }],
		};
		const user2: Message = { role: "user", content: "Follow up", timestamp: 3 };
		const binding = {
			conversationId: "conv-edit",
			syncedCount: 2,
			prefixDigest: messagePrefixDigest([user1]),
			modelId: "gemini-4-neon",
			lastAssistantDigest: assistantMessageDigest(originalAssistant),
		};
		expect(findContinuationDeltaStart([user1, originalAssistant, user2], binding)).toBe(2);
		expect(findContinuationDeltaStart([user1, editedAssistant, user2], binding)).toBeUndefined();
	});

	test("default omitted authMethod forwards GEMINI_API_KEY to spawned agy session", async () => {
		vi.stubEnv("GEMINI_API_KEY", "test-default-gemini-key");
		try {
			const streamFn = makeStream({ loadSettings: () => ({ enabled: true }) });
			const res = await collectStream(
				streamFn(
					testModel,
					{
						systemPrompt: "",
						messages: [{ role: "user", content: "Hello default auth", timestamp: 1 }],
						tools: [],
					} as never,
					{ sessionId: "s-default-auth", streamKind: "main" },
				),
			);
			expect(res.final.stopReason).toBe("stop");
			const rows = readWorkspaceLogs(agentDir);
			const startup = rows.find((r) => Array.isArray(r.envKeys));
			expect(startup?.envKeys).toContain("GEMINI_API_KEY");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("invalid explicit authMethod fails closed across settings, availability, auth and stream", async () => {
		const root = makeTmpDir("agy-invalid-auth-");
		const cfgDir = join(root, "agent");
		mkdirSync(cfgDir, { recursive: true });
		writeFileSync(
			join(cfgDir, "settings.json"),
			JSON.stringify({ antigravityAcpProvider: { enabled: true, authMethod: "oauth-personal" } }),
		);
		const fileSettings = loadAntigravityAcpSettingsFromDisk(root, cfgDir, {});
		expect(fileSettings.authMethod).toBeUndefined();
		expect(fileSettings.invalidAuthMethod).toBe("oauth-personal");

		writeFileSync(
			join(cfgDir, "settings.json"),
			JSON.stringify({ antigravityAcpProvider: { enabled: true, authMethod: "agent-platform" } }),
		);
		const envOverrideSettings = loadAntigravityAcpSettingsFromDisk(root, cfgDir, {
			SENPI_ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
		});
		expect(envOverrideSettings.authMethod).toBeUndefined();
		expect(envOverrideSettings.invalidAuthMethod).toBe("oauth-personal");

		writeFileSync(
			join(cfgDir, "settings.json"),
			JSON.stringify({ antigravityAcpProvider: { enabled: true, authMethod: "oauth-personal" } }),
		);
		const validEnvOverride = loadAntigravityAcpSettingsFromDisk(root, cfgDir, {
			SENPI_ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
		});
		expect(validEnvOverride.authMethod).toBe("gemini-api-key");
		expect(validEnvOverride.invalidAuthMethod).toBeUndefined();

		expect(
			await probeAgyAuthStatus({
				resolveExecutable: () => binPath,
				settings: fileSettings,
				parentEnv: { HOME: root, PATH: process.env.PATH, GEMINI_API_KEY: "present-key" },
			}),
		).toBe(false);

		const auth = createAntigravityAuthConfig({
			readSettings: () => fileSettings,
			readAuthStatus: async () => true,
			resolveExecutable: () => binPath,
			readStoredCredential: async () => undefined,
		});
		expect(await auth.check({})).toBeUndefined();
		await expect(auth.login({} as never)).rejects.toThrow(/Unsupported antigravity-acp authMethod "oauth-personal"/);

		const streamFn = makeStream({ loadSettings: () => fileSettings });
		const failed = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "should fail", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-invalid-auth", streamKind: "main" },
			),
		);
		expect(failed.final.stopReason).toBe("error");
		expect(failed.final.errorMessage).toContain('Unsupported antigravity-acp authMethod "oauth-personal"');
	});

	test("config-refresh replacement falling back to session/new bootstraps full history instead of late tool results only", async () => {
		const streamFn = makeStream();
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const userMsg: Message = { role: "user", content: 'CALL_MCP:read:{"path":"secret-anchor.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "Prompt v1", messages: [userMsg], tools: [readTool] } as never, {
				sessionId: "s-refresh-fallback",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		const live = getSession("s-refresh-fallback");
		if (live === undefined || live.conversationId === undefined) throw new Error("missing live session");
		await detachParkedTools(live);
		rmSync(join(live.workspace.dir, `.conv-${live.conversationId}.json`), { force: true });

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "LATE-RESULT-TOKEN" }],
			timestamp: 2,
		};
		const turn2 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "Prompt v2 changed",
					messages: [userMsg, turn1.final, toolResult],
					tools: [readTool],
				} as never,
				{ sessionId: "s-refresh-fallback", streamKind: "main" },
			),
		);
		expect(["stop", "toolUse"]).toContain(turn2.final.stopReason);
		const rows = readWorkspaceLogs(agentDir);
		const newSessions = rows.filter((r) => r.method === "session/new");
		expect(newSessions.length).toBeGreaterThanOrEqual(2);
		const promptRows = rows.filter((r) => r.method === "session/prompt");
		const lastPromptText = JSON.stringify(promptRows.at(-1)?.params ?? {});
		expect(lastPromptText).toContain("secret-anchor.txt");
		expect(lastPromptText).toContain("LATE-RESULT-TOKEN");
		expect(lastPromptText).toContain('tool_call name=\\"read\\"');
	});

	test("refreshModels skips spawning agy when offline or not opted in, and session_shutdown only closes owned sessions", async () => {
		const probeRoot = makeTmpDir("agy-ext-lifecycle-");
		const probeLog = join(probeRoot, "probe-called");
		const probeBin = join(probeRoot, "probe-agy");
		writeFileSync(probeBin, `#!/bin/sh\necho "$@" >> ${JSON.stringify(probeLog)}\nexit 0\n`, { mode: 0o700 });
		const isolatedAgentDir = join(probeRoot, "agent");
		mkdirSync(isolatedAgentDir, { recursive: true });
		vi.stubEnv("SENPI_CODING_AGENT_DIR", isolatedAgentDir);
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_EXECUTABLE", probeBin);
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", "false");
		try {
			const createHost = () => {
				let registered: { refreshModels?: (ctx: unknown) => Promise<unknown[]> } | undefined;
				const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
				const host = {
					registerProvider(_id: string, config: { refreshModels?: (ctx: unknown) => Promise<unknown[]> }) {
						registered = config;
					},
					registerTool() {},
					getAllTools: () => [],
					appendEntry() {},
					on(event: string, fn: (...args: unknown[]) => unknown) {
						const list = handlers.get(event) ?? [];
						list.push(fn);
						handlers.set(event, list);
					},
				};
				antigravityAcpExtension(host as never);
				if (registered?.refreshModels === undefined) throw new Error("missing refreshModels");
				return { refreshModels: registered.refreshModels, handlers };
			};

			const extA = createHost();
			const extB = createHost();
			const signal = new AbortController().signal;

			writeFileSync(
				join(isolatedAgentDir, "settings.json"),
				JSON.stringify({ antigravityAcpProvider: { enabled: true } }),
			);
			await extA.refreshModels({ allowNetwork: false, signal });
			expect(existsSync(probeLog)).toBe(false);

			writeFileSync(join(isolatedAgentDir, "settings.json"), JSON.stringify({}));
			await extA.refreshModels({ allowNetwork: true, signal });
			expect(existsSync(probeLog)).toBe(false);

			const streamFn = makeStream();
			const turn = await collectStream(
				streamFn(
					testModel,
					{
						systemPrompt: "",
						messages: [{ role: "user", content: "Keep alive", timestamp: 1 }],
						tools: [],
					} as never,
					{ sessionId: "s-owned-by-A", streamKind: "main" },
				),
			);
			expect(turn.final.stopReason).toBe("stop");
			expect(activeSessionCount()).toBe(1);
			for (const fn of extA.handlers.get("session_start") ?? []) {
				await fn(
					{ reason: "new" },
					{ cwd: projectDir, sessionManager: { getSessionId: () => "s-owned-by-A", getBranch: async () => [] } },
				);
			}
			for (const fn of extB.handlers.get("session_start") ?? []) {
				await fn(
					{ reason: "new" },
					{ cwd: projectDir, sessionManager: { getSessionId: () => "s-owned-by-B", getBranch: async () => [] } },
				);
			}
			for (const fn of extB.handlers.get("session_shutdown") ?? []) {
				await fn({}, {});
			}
			expect(getSession("s-owned-by-A")?.exited).toBe(false);
			expect(activeSessionCount()).toBe(1);

			for (const fn of extA.handlers.get("session_shutdown") ?? []) {
				await fn({}, {});
			}
			expect(getSession("s-owned-by-A")).toBeUndefined();
			expect(activeSessionCount()).toBe(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("rejects ambiguous nameless bridge permission titles and nameless builtin tool_call updates (H1)", async () => {
		const options = [
			{ optionId: "allow", kind: "allow_once" },
			{ optionId: "deny", kind: "reject_once" },
		];
		expect(
			decidePermissionOutcome({
				toolCall: { title: "Run command: echo mcp_senpi-host_read" },
				options,
			}).allowed,
		).toBe(false);
		expect(
			decidePermissionOutcome({
				toolCall: { title: "mcp_senpi-host_read", kind: "execute" },
				options,
			}).allowed,
		).toBe(false);
		expect(
			decidePermissionOutcome({
				toolCall: { title: "mcp_senpi-host_read && whoami" },
				options,
			}).allowed,
		).toBe(false);
		expect(
			decidePermissionOutcome({
				toolCall: { title: "mcp_senpi-host_read" },
				options,
			}).allowed,
		).toBe(true);

		const streamFn = makeStream();
		const refused = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "EMIT_NAMELESS_BUILTIN_CALL", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-nameless-builtin", streamKind: "main" },
			),
		);
		expect(refused.final.stopReason).toBe("error");
		expect(refused.final.errorMessage).toContain("Run command: echo mcp_senpi-host_read");
	});

	test("replays full history while within budget, compacts only over budget, and preserves historical images (H2, M2)", () => {
		const bigToolBody = `START-${"X".repeat(3_500)}-END`;
		const bigAssistantText = `HEAD-${"Y".repeat(7_500)}-TAIL`;
		const history: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Inspect this screenshot" },
					{ type: "image", data: "HIST_IMG_1", mimeType: "image/png" },
				],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: bigAssistantText }],
				api: "antigravity-acp",
				provider: "antigravity-acp",
				model: "gemini-4-neon",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "t-1",
				toolName: "read",
				isError: false,
				content: [
					{ type: "text", text: bigToolBody },
					{ type: "image", data: "HIST_IMG_2", mimeType: "image/jpeg" },
				],
				timestamp: 3,
			},
		];
		const followUp: Message[] = [{ role: "user", content: "Describe the image above", timestamp: 4 }];

		const blocks = renderBootstrapBlocks(history, followUp);
		const joinedText = blocks
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		expect(joinedText).toContain(bigToolBody);
		expect(joinedText).toContain(bigAssistantText);
		expect(joinedText).not.toContain("chars omitted");
		const images = blocks.filter((b) => b.type === "image");
		expect(images).toEqual([
			{ type: "image", data: "HIST_IMG_1", mimeType: "image/png" },
			{ type: "image", data: "HIST_IMG_2", mimeType: "image/jpeg" },
		]);

		const textBoot = renderBootstrap(history, followUp);
		expect(textBoot).toContain(bigToolBody);
		expect(textBoot).toContain(bigAssistantText);

		// Exceeding MAX_BOOTSTRAP_CHARS activates compaction.
		const hugeHistory: Message[] = Array.from({ length: 15 }, (_, idx) => ({
			role: "toolResult" as const,
			toolCallId: `huge-${idx}`,
			toolName: "read",
			isError: false,
			content: [{ type: "text" as const, text: `M${idx}-` + "Z".repeat(12_000) }],
			timestamp: idx + 1,
		}));
		const compactedBlocks = renderBootstrapBlocks(hugeHistory, followUp);
		const compactedText = compactedBlocks
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		expect(compactedText).toContain("chars omitted");
		expect(compactedText.length).toBeLessThanOrEqual(120_000);
	});

	test("prevents continuity fallback after compaction or history rewrites while keeping pure index shifts (H3)", () => {
		const user1: Message = { role: "user", content: "Early question", timestamp: 1 };
		const user2: Message = { role: "user", content: "Second question", timestamp: 2 };
		const assistant2: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Second answer" }],
			api: "antigravity-acp",
			provider: "antigravity-acp",
			model: "gemini-4-neon",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 3,
		};
		const user3: Message = { role: "user", content: "Third question", timestamp: 4 };
		const binding = {
			conversationId: "conv-rewrite",
			syncedCount: 3,
			prefixDigest: messagePrefixDigest([user1, user2]),
			modelId: "gemini-4-neon",
			lastAssistantDigest: assistantMessageDigest(assistant2),
			lastInputDigest: messageAnchorDigest(user2),
		};

		// Compaction replaces user1 with a summary, keeping (user2, assistant2) intact: must reject continuity!
		const summary: Message = { role: "user", content: "[Compaction summary of earlier chat]", timestamp: 1 };
		expect(findContinuationDeltaStart([summary, user2, assistant2, user3], binding)).toBeUndefined();

		// Pure index shift caused by non-conversational system message keeps prefix equivalence intact.
		const sys: Message = { role: "system", content: "system notice", timestamp: 0 } as never;
		expect(findContinuationDeltaStart([sys, user1, user2, assistant2, user3], binding)).toBe(4);
	});

	test("invalidates resident sessions and bindings on session_compact and session_tree (H3)", async () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const host = {
			registerProvider() {},
			registerTool() {},
			getAllTools: () => [],
			appendEntry() {},
			on(event: string, fn: (...args: unknown[]) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
		};
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", "false");
		try {
			antigravityAcpExtension(host as never);
			const streamFn = makeStream();
			const turn = await collectStream(
				streamFn(
					testModel,
					{
						systemPrompt: "",
						messages: [{ role: "user", content: "Before compact", timestamp: 1 }],
						tools: [],
					} as never,
					{ sessionId: "s-compact-hook", streamKind: "main" },
				),
			);
			expect(turn.final.stopReason).toBe("stop");
			expect(getSession("s-compact-hook")).toBeDefined();
			expect(getBinding("s-compact-hook")).toBeDefined();

			for (const fn of handlers.get("session_compact") ?? []) {
				fn({}, { sessionManager: { getSessionId: () => "s-compact-hook", getBranch: async () => [] } });
			}
			expect(getSession("s-compact-hook")).toBeUndefined();
			expect(getBinding("s-compact-hook")).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("awaits shared detachment transition and replaces session when cancellation times out (H4)", async () => {
		const streamFn = makeStream({ cancelTimeoutMs: 120 });
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const userMsg: Message = { role: "user", content: 'CALL_MCP_HANG_CANCEL:read:{"path":"slow.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools: [readTool] } as never, {
				sessionId: "s-detach-race",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");
		const sessBefore = getSession("s-detach-race");
		if (sessBefore === undefined) throw new Error("expected active session");

		// Start detachment without awaiting yet; next turn must await the shared transition and replace on cancel timeout.
		const detachPromise = detachParkedTools(sessBefore, "timed out");
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "AFTER_TIMEOUT_BODY" }],
			timestamp: 2,
		};
		const turn2 = await collectStream(
			streamFn(
				testModel,
				{ systemPrompt: "", messages: [userMsg, turn1.final, toolResult], tools: [readTool] } as never,
				{ sessionId: "s-detach-race", streamKind: "main" },
			),
		);
		expect(await detachPromise).toBe(false);
		expect(turn2.final.stopReason).toBe("stop");
		const sessAfter = getSession("s-detach-race");
		expect(sessAfter).toBeDefined();
		expect(sessAfter).not.toBe(sessBefore);
	});

	test("protects replacement workspace from retired child close cleanup and tracks mtime + cross-process ownership (H5, H10)", async () => {
		const prepared1 = await prepareAgySession({
			key: "s-ws-protect",
			agentDir,
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		const session1 = await startAgySession({
			prepared: prepared1,
			executable: binPath,
			modelId: "gemini-4-neon",
			tools: [],
			authMethod: "gemini-api-key",
		});
		const dir = session1.workspace.dir;
		const closePromise = new Promise<void>((resolve) => session1.process.once("close", () => resolve()));

		// Close retired session with keepConversation: false, then immediately prepare & start a replacement for the same key.
		closeSession("s-ws-protect", "turn_error", { keepConversation: false });
		const prepared2 = await prepareAgySession({
			key: "s-ws-protect",
			agentDir,
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		const session2 = await startAgySession({
			prepared: prepared2,
			executable: binPath,
			modelId: "gemini-4-neon",
			tools: [],
			authMethod: "gemini-api-key",
		});
		await closePromise;
		expect(existsSync(dir)).toBe(true);
		expect(existsSync(join(dir, ".agents", "agents", "senpi-host", "agent.md"))).toBe(true);
		closeSession("s-ws-protect", "test_done", { keepConversation: false });
		expect(session2.workspace.dir).toBe(dir);

		// H10: prepareSessionWorkspace refreshes mtime on reuse; cross-process owner prevents pruning while alive.
		const wsRoot = makeTmpDir("agy-ws-h10-");
		const reused = prepareSessionWorkspace({
			rootDir: wsRoot,
			sessionKey: "reused-key",
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		const nowMs = Date.now();
		const oldDate = new Date(nowMs - 10 * 24 * 60 * 60 * 1_000);
		utimesSync(reused.dir, oldDate, oldDate);
		prepareSessionWorkspace({
			rootDir: wsRoot,
			sessionKey: "reused-key",
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		expect(pruneStaleSessionWorkspaces(wsRoot, { maxAgeMs: 7 * 24 * 60 * 60 * 1_000, now: nowMs })).toBe(0);
		expect(existsSync(reused.dir)).toBe(true);

		const owned = prepareSessionWorkspace({
			rootDir: wsRoot,
			sessionKey: "other-proc-key",
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		acquireWorkspaceOwnership(owned.dir, "other-proc-token", 999_999, nowMs - 10 * 24 * 60 * 60 * 1_000);
		utimesSync(owned.dir, oldDate, oldDate);
		expect(
			pruneStaleSessionWorkspaces(wsRoot, {
				maxAgeMs: 7 * 24 * 60 * 60 * 1_000,
				now: nowMs,
				isPidAlive: (pid) => pid === 999_999,
			}),
		).toBe(0);
		expect(existsSync(owned.dir)).toBe(true);
		expect(
			pruneStaleSessionWorkspaces(wsRoot, {
				maxAgeMs: 7 * 24 * 60 * 60 * 1_000,
				now: nowMs,
				isPidAlive: () => false,
			}),
		).toBe(1);
		expect(existsSync(owned.dir)).toBe(false);
		releaseWorkspaceOwnership(owned.dir, "other-proc-token");
	});

	test("reconfigures changed model or reasoning before releasing parked tool results (H6)", async () => {
		const streamFn = makeStream();
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const userMsg: Message = { role: "user", content: 'CALL_MCP:read:{"path":"switch.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools: [readTool] } as never, {
				sessionId: "s-parked-reconfig",
				streamKind: "main",
				reasoning: "high",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "SWITCHED_BODY" }],
			timestamp: 2,
		};
		const claudeModel: Model<Api> = { ...testModel, id: "claude-opus-5-5" };
		const turn2 = await collectStream(
			streamFn(
				claudeModel,
				{ systemPrompt: "", messages: [userMsg, turn1.final, toolResult], tools: [readTool] } as never,
				{ sessionId: "s-parked-reconfig", streamKind: "main", reasoning: "medium" },
			),
		);
		expect(turn2.final.stopReason).toBe("stop");
		expect(turn2.final.responseModel).toBe("claude-opus-5-5-medium");
		expect(turn2.final.providerThinkingLevel).toBe("medium");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toContain("LATE_RECEIVED:");
		expect(text?.type === "text" ? text.text : "").toContain(":claude-opus-5-5:medium:");
	});

	test("drains queued ACP updates before emitting host tool calls during coalesce window (H7)", async () => {
		const streamFn = makeStream({ toolBatchCoalesceMs: 40 });
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const turn1 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "COALESCE_TEXT_AND_TOOL", timestamp: 1 }],
					tools: [readTool],
				} as never,
				{ sessionId: "s-drain-order", streamKind: "main" },
			),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const textIndex = turn1.final.content.findIndex((b) => b.type === "text" && b.text.includes("BEFORE_TOOL_TEXT"));
		const toolIndex = turn1.final.content.findIndex((b) => b.type === "toolCall");
		expect(textIndex).toBeGreaterThanOrEqual(0);
		expect(toolIndex).toBeGreaterThan(textIndex);
	});

	test("tracks config_option_update notifications and rejects mid-turn control drift (H8)", async () => {
		const streamFn = makeStream();
		const res = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "EMIT_CONFIG_DRIFT", timestamp: 1 }],
					tools: [],
				} as never,
				{ sessionId: "s-config-drift", streamKind: "main", reasoning: "high" },
			),
		);
		expect(res.final.stopReason).toBe("error");
		expect(res.final.errorMessage).toContain("control drift");
	});

	test("a queued stale config snapshot cannot overwrite controls verified after it (H8 replay)", async () => {
		const streamFn = makeStream();
		const claudeModel: Model<Api> = { ...testModel, id: "claude-opus-5-5" };
		const u1: Message = { role: "user", content: "EMIT_STALE_IDLE_CONFIG", timestamp: 1 };
		const t1 = await collectStream(
			streamFn(claudeModel, { systemPrompt: "", messages: [u1], tools: [] } as never, {
				sessionId: "s-stale-replay",
				streamKind: "main",
				reasoning: "high",
			}),
		);
		expect(t1.final.stopReason).toBe("stop");
		const u2: Message = { role: "user", content: "second", timestamp: 3 };
		const t2 = await collectStream(
			streamFn(claudeModel, { systemPrompt: "", messages: [u1, t1.final, u2], tools: [] } as never, {
				sessionId: "s-stale-replay",
				streamKind: "main",
				reasoning: "medium",
			}),
		);
		expect(t2.final.stopReason).toBe("stop");
		const u3: Message = { role: "user", content: "third", timestamp: 5 };
		const t3 = await collectStream(
			streamFn(claudeModel, { systemPrompt: "", messages: [u1, t1.final, u2, t2.final, u3], tools: [] } as never, {
				sessionId: "s-stale-replay",
				streamKind: "main",
				reasoning: "high",
			}),
		);
		expect(t3.final.stopReason).toBe("stop");
		const thoughtSets = readWorkspaceLogs(agentDir)
			.filter((row) => row.method === "session/set_config_option")
			.map((row) => row.params as { configId?: string; value?: string })
			.filter((p) => p.configId === "thought_level")
			.map((p) => p.value);
		// Turn 2 switches the server to medium; turn 3 must switch it back rather than trust the replayed "high".
		expect(thoughtSets.slice(-2)).toEqual(["medium", "high"]);
		expect(t3.final.providerThinkingLevel).toBe("high");
	});

	test("retired child exit does not release the replacement's owner record when the token is reused (H10)", async () => {
		const input = { key: "s-owner-reuse", agentDir, systemPrompt: "sys", projectCwd: projectDir, tools: [] };
		const prepared1 = await prepareAgySession(input);
		const session1 = await startAgySession({
			prepared: prepared1,
			executable: binPath,
			modelId: "gemini-4-neon",
			tools: [],
			authMethod: "gemini-api-key",
		});
		const retiredClosed = new Promise<void>((resolve) => session1.process.once("close", () => resolve()));
		// Production order: the replacement is prepared while the old session is still resident.
		const prepared2 = await prepareAgySession(input);
		expect(prepared2.token).toBe(prepared1.token);
		const session2 = await startAgySession({
			prepared: prepared2,
			executable: binPath,
			modelId: "gemini-4-neon",
			tools: [],
			authMethod: "gemini-api-key",
		});
		await retiredClosed;
		expect(getSession("s-owner-reuse")).toBe(session2);
		expect(session2.exited).toBe(false);
		expect(hasLiveWorkspaceOwner(session2.workspace.dir)).toBe(true);
	});

	test("keeps branch properties whose constraints differ only inside const data named title/description (M6)", () => {
		const tool: Tool = {
			name: "pick",
			description: "Pick",
			parameters: {
				type: "object",
				properties: { x: { const: { title: "A" } } },
				anyOf: [{ properties: { x: { const: { title: "B" } } } }],
			} as never,
		};
		const [bridged] = bridgeTools([tool], []);
		const anyOf = bridged?.inputSchema.anyOf as Array<Record<string, unknown>> | undefined;
		expect(anyOf?.[0]?.properties).toEqual({ x: { const: { title: "B" } } });

		// Long literal `description` data inside const/enum/default/examples is never truncated as an annotation.
		const prefix = "x".repeat(170);
		const literalTool: Tool = {
			name: "pick-long",
			description: "Pick",
			parameters: {
				type: "object",
				properties: {
					x: { const: { description: `${prefix}A` } },
					y: { enum: [{ description: `${prefix}E` }], default: { description: `${prefix}D` } },
				},
				anyOf: [{ properties: { x: { const: { description: `${prefix}B` } } } }],
			} as never,
		};
		const [bridgedLiteral] = bridgeTools([literalTool], []);
		const literalSchema = bridgedLiteral?.inputSchema as {
			properties: Record<string, unknown>;
			anyOf: Array<Record<string, unknown>>;
		};
		expect(literalSchema.properties).toEqual({
			x: { const: { description: `${prefix}A` } },
			y: { enum: [{ description: `${prefix}E` }], default: { description: `${prefix}D` } },
		});
		expect(literalSchema.anyOf[0]?.properties).toEqual({ x: { const: { description: `${prefix}B` } } });
	});

	test("abort during a pending detach does not publish the call as detached until detachIds runs (H4)", async () => {
		const queue = new ToolCallQueue();
		const controller = new AbortController();
		const call = queue.enqueue("read", { path: "a" }, controller.signal);
		const rejected = call.then(
			() => false,
			() => true,
		);
		const ids = queue.beginDetach();
		controller.abort();
		expect(await rejected).toBe(true);
		expect(queue.isDetached(ids[0] ?? "")).toBe(false);
		expect(queue.detachIds(new Set(ids), "timed out")).toEqual(ids);
		expect(queue.isDetached(ids[0] ?? "")).toBe(true);
	});

	test("marks placeholder model costs as unknown so calculateCost sets costUnknown (M1)", () => {
		const models = toProviderModels(STATIC_AGY_MODELS);
		expect(models.length).toBeGreaterThan(0);
		for (const m of models) {
			expect(m.cost.unknown).toBe(true);
		}
		const firstModel = models[0];
		if (firstModel === undefined) throw new Error("expected provider model");
		const sample = {
			...firstModel,
			api: "antigravity-acp",
			provider: "antigravity-acp",
			baseUrl: "antigravity-acp",
		} as unknown as Model<Api>;
		const usage = {
			input: 1_000,
			output: 500,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_500,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(sample, usage);
		expect((usage as { costUnknown?: true }).costUnknown).toBe(true);
	});

	test("preserves conversation binding when resume startup fails due to abort (M3)", async () => {
		const prepared = await prepareAgySession({
			key: "s-resume-preserve",
			agentDir,
			systemPrompt: "sys",
			projectCwd: projectDir,
			tools: [],
		});
		const initialBinding = {
			conversationId: "conv-existing-1",
			syncedCount: 2,
			prefixDigest: messagePrefixDigest([{ role: "user", content: "hi", timestamp: 1 }]),
			modelId: "gemini-4-neon",
		};
		seedBinding("s-resume-preserve", initialBinding);

		const aborted = new AbortController();
		aborted.abort(new Error("user cancelled startup"));
		await expect(
			startAgySession({
				prepared,
				executable: binPath,
				modelId: "gemini-4-neon",
				conversationId: "conv-existing-1",
				tools: [],
				authMethod: "gemini-api-key",
				signal: aborted.signal,
			}),
		).rejects.toThrow("user cancelled startup");

		expect(getBinding("s-resume-preserve")).toEqual(initialBinding);
	});

	test("prefers global settings.jsonc over stale settings.json for provider settings (M4)", () => {
		const tmp = makeTmpDir("agy-jsonc-");
		writeFileSync(
			join(tmp, "settings.json"),
			JSON.stringify({ antigravityAcpProvider: { enabled: true, executablePath: "/stale/agy" } }),
		);
		writeFileSync(
			join(tmp, "settings.jsonc"),
			`// active global jsonc\n{\n  "antigravityAcpProvider": {\n    "enabled": false,\n    "executablePath": "/active/agy",\n  },\n}\n`,
		);
		expect(loadAntigravityAcpSettingsFromDisk(projectDir, tmp, {})).toEqual({
			enabled: false,
			executablePath: "/active/agy",
		});
	});

	test("invokes options.onPayload and honors replacements on bootstrap, delta and late tool results (M5)", async () => {
		const streamFn = makeStream({ holdLimitMs: 30 });
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const seenPayloads: unknown[] = [];

		// 1. Bootstrap replacement
		const turn1 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [{ role: "user", content: "ORIGINAL_1", timestamp: 1 }],
					tools: [readTool],
				} as never,
				{
					sessionId: "s-onpayload",
					streamKind: "main",
					onPayload: (payload) => {
						seenPayloads.push(payload);
						return {
							sessionId: (payload as { sessionId: string }).sessionId,
							prompt: [{ type: "text", text: "REPLACED_BOOTSTRAP" }],
						};
					},
				},
			),
		);
		expect(turn1.final.stopReason).toBe("stop");
		const t1 = turn1.final.content.find((b) => b.type === "text");
		expect(t1?.type === "text" ? t1.text : "").toContain("REPLACED_BOOTSTRAP");

		// 2. Delta replacement
		const user1: Message = { role: "user", content: "ORIGINAL_1", timestamp: 1 };
		const user2: Message = { role: "user", content: "ORIGINAL_2", timestamp: 2 };
		const turn2 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [user1, turn1.final, user2], tools: [readTool] } as never, {
				sessionId: "s-onpayload",
				streamKind: "main",
				onPayload: (payload) => {
					seenPayloads.push(payload);
					return {
						sessionId: (payload as { sessionId: string }).sessionId,
						prompt: [{ type: "text", text: 'CALL_MCP:read:{"path":"p.txt"}' }],
					};
				},
			}),
		);
		expect(turn2.final.stopReason).toBe("toolUse");
		const call = turn2.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		// Wait for hold timer detach, then verify onPayload fires on late-tool-result prompt too.
		const sess = getSession("s-onpayload");
		if (sess === undefined) throw new Error("expected active session");
		await detachParkedTools(sess, "detached for onPayload test");
		const toolRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "raw-tool" }],
			timestamp: 3,
		};
		const turn3 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [user1, turn1.final, user2, turn2.final, toolRes],
					tools: [readTool],
				} as never,
				{
					sessionId: "s-onpayload",
					streamKind: "main",
					onPayload: (payload) => {
						seenPayloads.push(payload);
						const p = payload as { sessionId: string; prompt: Array<{ type: string; text?: string }> };
						return {
							sessionId: p.sessionId,
							prompt: [{ type: "text", text: `${p.prompt[0]?.text ?? ""}\nONPAYLOAD_LATE_MARKER` }],
						};
					},
				},
			),
		);
		expect(turn3.final.stopReason).toBe("stop");
		const t3 = turn3.final.content.find((b) => b.type === "text");
		expect(t3?.type === "text" ? t3.text : "").toContain("ONPAYLOAD_LATE_MARKER");
		expect(seenPayloads).toHaveLength(3);
	});

	test("preserves native image blocks in steering messages on the parked-tool path (M7)", async () => {
		const streamFn = makeStream();
		const readTool: Tool = {
			name: "read",
			description: "Read file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		};
		const userMsg: Message = { role: "user", content: 'CALL_MCP:read:{"path":"img.txt"}', timestamp: 1 };
		const turn1 = await collectStream(
			streamFn(testModel, { systemPrompt: "", messages: [userMsg], tools: [readTool] } as never, {
				sessionId: "s-parked-steer-img",
				streamKind: "main",
			}),
		);
		expect(turn1.final.stopReason).toBe("toolUse");
		const call = turn1.final.content.find((b) => b.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing toolCall");

		const toolRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "ok" }],
			timestamp: 2,
		};
		const steeringWithImg: Message = {
			role: "user",
			content: [
				{ type: "text", text: "See attached" },
				{ type: "image", data: "STEER_PNG_DATA", mimeType: "image/png" },
			],
			timestamp: 3,
		};
		const turn2 = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [userMsg, turn1.final, toolRes, steeringWithImg],
					tools: [readTool],
				} as never,
				{ sessionId: "s-parked-steer-img", streamKind: "main" },
			),
		);
		expect(turn2.final.stopReason).toBe("stop");
		const text = turn2.final.content.find((b) => b.type === "text");
		expect(text?.type === "text" ? text.text : "").toContain("TOOL_IMAGES=image/png:STEER_PNG_DATA");
	});

	test("classifyError avoids false auth/429 matches on signing, timestamps and ports while matching real failures (M8)", () => {
		expect(classifyError(new Error("TLS signing certificate failed"))).toBe("TLS signing certificate failed");
		expect(classifyError(new Error("re-assigning worker on 127.0.0.1:42900 at 2026-12-01T14:29:42.429Z"))).toBe(
			"re-assigning worker on 127.0.0.1:42900 at 2026-12-01T14:29:42.429Z",
		);
		expect(classifyError(new Error("pid 429 crashed"))).toBe("pid 429 crashed");

		expect(classifyError(new Error("Please sign in to continue"))).toContain("Antigravity CLI authentication failed");
		expect(classifyError(new Error("sign-in required"))).toContain("Antigravity CLI authentication failed");
		expect(classifyError(new Error("HTTP 429 Too Many Requests"))).toContain("(429 rate limit)");
		expect(classifyError(new Error("status: 429"))).toContain("(429 rate limit)");
		expect(classifyError(new Error("RESOURCE_EXHAUSTED"))).toContain("(429 rate limit)");
		expect(classifyError(new Error("Request rate-limited"))).toContain("(429 rate limit)");
	});

	test("uses catalog server/group identity instead of splitting underscored MCP names and leaves transcript untouched (M11, M12)", async () => {
		const offered = new Set<string>();
		const pi = {
			getAllTools: () => [
				{ name: "mcp_team_a_read", exposure: "search" as const, allowLazyActivation: true },
				{ name: "mcp_team_a_write", exposure: "search" as const, allowLazyActivation: true },
				{ name: "mcp_team_b_write", exposure: "search" as const, allowLazyActivation: true },
			],
			getToolSearchCatalog: () => [
				{ name: "mcp_team_a_read", source: "mcp", group: "team_a" },
				{ name: "mcp_team_a_write", source: "mcp", group: "team_a" },
				{ name: "mcp_team_b_write", source: "mcp", group: "team_b" },
			],
		};
		const event = {
			toolName: "tool_search",
			isError: false,
			details: { matched: ["mcp_team_a_read"] },
			content: [
				{
					type: "text" as const,
					text: "Found 1 tool(s). Nothing was activated; call one by name and it activates on that first call:\n\n- mcp_team_a_read - Read team A",
				},
			],
		};
		const overlay = collectToolSearchMatchesForAntigravity(
			pi,
			event,
			{ model: { provider: "antigravity-acp" } as never },
			offered,
		);
		expect([...offered].sort()).toEqual(["mcp_team_a_read", "mcp_team_a_write"]);
		expect(offered.has("mcp_team_b_write")).toBe(false);
		if (overlay === undefined) throw new Error("expected overlay");
		const formatted = formatToolSearchContentForBridge(event.content, overlay);
		const text = formatted[0]?.type === "text" ? formatted[0].text : "";
		expect(text).toContain(`${BRIDGE_TOOL_PREFIX}mcp_team_a_write`);
		expect(text).not.toContain("mcp_team_b_write");

		// End-to-end: extension tool_result leaves shared transcript untouched, while ACP stream renders bridge names.
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		let registeredProvider: { streamSimple?: ReturnType<typeof createAntigravityStream> } | undefined;
		const extHost = {
			registerProvider(_id: string, cfg: { streamSimple?: ReturnType<typeof createAntigravityStream> }) {
				registeredProvider = cfg;
			},
			registerTool() {},
			getAllTools: () => pi.getAllTools(),
			appendEntry() {},
			on(name: string, fn: (...args: unknown[]) => unknown) {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
		};
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", "false");
		try {
			antigravityAcpExtension(extHost as never);
			expect(registeredProvider?.streamSimple).toBeDefined();
			for (const fn of handlers.get("tool_result") ?? []) {
				const ret = fn(
					{ ...event, toolCallId: "tc-search-1" },
					{
						model: { provider: "antigravity-acp" },
						sessionManager: { getSessionId: () => "s-ts-clean", getBranch: async () => [] },
					},
				);
				expect(ret).toBeUndefined();
			}
			expect(event.content[0].text).toContain("- mcp_team_a_read - Read team A");
			expect(event.content[0].text).not.toContain(BRIDGE_TOOL_PREFIX);
		} finally {
			vi.unstubAllEnvs();
		}

		// Also verify stream.ts formatToolResultContent applies ACP-only bridge wording in outgoing prompt.
		const overlays = new Map([["tc-search-1", overlay]]);
		const streamFn = makeStream({
			formatToolResultContent: (_key, msg) => {
				const found = overlays.get(msg.toolCallId);
				return found ? formatToolSearchContentForBridge(msg.content, found) : msg.content;
			},
		});
		const seenPrompts: string[] = [];
		const rawToolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "tc-search-1",
			toolName: "tool_search",
			isError: false,
			content: [...event.content],
			timestamp: 2,
		};
		const res = await collectStream(
			streamFn(
				testModel,
				{
					systemPrompt: "",
					messages: [
						{ role: "user", content: "find tools", timestamp: 1 },
						rawToolResult,
						{ role: "user", content: "continue", timestamp: 3 },
					],
					tools: [],
				} as never,
				{
					sessionId: "s-ts-acp-only",
					streamKind: "main",
					onPayload: (payload) => {
						seenPrompts.push(JSON.stringify(payload));
						return undefined;
					},
				},
			),
		);
		expect(res.final.stopReason).toBe("stop");
		expect(seenPrompts.join("\n")).toContain(`${BRIDGE_TOOL_PREFIX}mcp_team_a_read`);
		expect(rawToolResult.content[0]?.type === "text" ? rawToolResult.content[0].text : "").not.toContain(
			BRIDGE_TOOL_PREFIX,
		);
	});

	test("awaits async sessionManager.getBranch() on session_start resume and session_tree", async () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const host = {
			registerProvider() {},
			registerTool() {},
			getAllTools: () => [],
			appendEntry() {},
			on(event: string, fn: (...args: unknown[]) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
		};
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", "false");
		try {
			antigravityAcpExtension(host as never);
			const bindingData = {
				schemaVersion: 1,
				conversationId: "conv-async-branch",
				syncedCount: 2,
				prefixDigest: "digest-async-prefix",
				modelId: "gemini-4-neon",
			};
			const branchEntry = { type: "custom", customType: "antigravity-acp-binding", data: bindingData };
			for (const fn of handlers.get("session_start") ?? []) {
				await fn(
					{ reason: "resume" },
					{
						cwd: projectDir,
						sessionManager: {
							getSessionId: () => "s-async-resume",
							getBranch: async () => [branchEntry],
						},
					},
				);
			}
			expect(getBinding("s-async-resume")?.conversationId).toBe("conv-async-branch");

			const treeData = {
				schemaVersion: 1,
				conversationId: "conv-async-tree",
				syncedCount: 4,
				prefixDigest: "digest-tree-prefix",
				modelId: "gemini-4-carbon",
			};
			for (const fn of handlers.get("session_tree") ?? []) {
				await fn(
					{},
					{
						sessionManager: {
							getSessionId: () => "s-async-resume",
							getBranch: async () => [{ type: "custom", customType: "antigravity-acp-binding", data: treeData }],
						},
					},
				);
			}
			expect(getBinding("s-async-resume")?.conversationId).toBe("conv-async-tree");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

function readDirFiles(root: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) out.push(...readDirFiles(full));
		else out.push(full);
	}
	return out;
}
