import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "../../src/core/extensions/types.ts";
import { loadSubscriptionSettings } from "../../src/core/extensions/builtin/antigravity-acp/subscription-settings.ts";
import { registerSubscriptionTools } from "../../src/core/extensions/builtin/antigravity-acp/subscription-tools.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function directory(): string {
	const root = mkdtempSync(join(tmpdir(), "agy-delegation-test-"));
	roots.push(root);
	return root;
}

describe("subscription delegation opt-in", () => {
	test("ignores project opt-in and the API provider login", () => {
		const root = directory();
		mkdirSync(join(root, ".senpi"));
		writeFileSync(
			join(root, ".senpi", "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: { enabled: true, subscription: { enabled: true } },
			}),
		);
		writeFileSync(join(root, "settings.json"), JSON.stringify({ antigravityAcpProvider: { enabled: true } }));
		expect(loadSubscriptionSettings(root, {})).toEqual({});
	});

	test.each([
		["true", true],
		["TRUE", true],
		["True", true],
		["1", true],
		["false", false],
		["0", false],
		["garbage", false],
	] as const)("environment opt-in fails closed for %s", (value, expected) => {
		const root = directory();
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: { subscription: { enabled: true } },
			}),
		);
		expect(loadSubscriptionSettings(root, { SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED: value }).enabled).toBe(
			expected,
		);
	});

	test.each([false, true])("registers delegation tools only for explicit subscription opt-in %s", (enabled) => {
		const root = directory();
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", enabled ? "true" : "false");
		const names: string[] = [];
		const host: Pick<ExtensionAPI, "registerTool"> = {
			registerTool(tool) {
				names.push(tool.name);
			},
		};
		registerSubscriptionTools(host, root);
		expect(names).toEqual(enabled ? ["antigravity_acp_models", "antigravity_acp_task"] : []);
	});

	test("prefers global settings.jsonc over stale settings.json and ignores project jsonc", () => {
		const root = directory();
		mkdirSync(join(root, ".senpi"));
		writeFileSync(
			join(root, ".senpi", "settings.jsonc"),
			`// untrusted project override\n{ "antigravityAcpProvider": { "subscription": { "enabled": true, }, }, }\n`,
		);
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({ antigravityAcpProvider: { subscription: { enabled: true } } }),
		);
		writeFileSync(
			join(root, "settings.jsonc"),
			`// active jsonc disables delegation\n{ "antigravityAcpProvider": { "subscription": { "enabled": false, }, }, }\n`,
		);
		expect(loadSubscriptionSettings(root, {})).toEqual({ enabled: false });

		writeFileSync(
			join(root, "settings.jsonc"),
			`/* active jsonc enables delegation */\n{ "antigravityAcpProvider": { "subscription": { "enabled": true, }, }, }\n`,
		);
		expect(loadSubscriptionSettings(root, {})).toEqual({ enabled: true });
	});

	test("antigravity_acp_task returns structured verified result JSON in text content", async () => {
		const root = directory();
		const fakeBin = join(root, "fake-agy.cjs");
		writeFileSync(
			fakeBin,
			`#!/usr/bin/env node
const readline = require("node:readline");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let model = "gemini-4-neon";
let thought = "high";
const cfg = () => [
  { id: "model", currentValue: model, options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] },
  { id: "thought_level", currentValue: thought, options: [{ value: "low" }, { value: "high" }] },
];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { authMethods: [{ id: "oauth-personal" }] } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sub-1", configOptions: cfg() } });
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") model = msg.params.value;
    if (msg.params.configId === "thought_level") thought = msg.params.value;
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: cfg() } });
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sub-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "verified body" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		chmodSync(fakeBin, 0o700);
		writeFileSync(
			join(root, "settings.jsonc"),
			`{ "antigravityAcpProvider": { "executablePath": ${JSON.stringify(fakeBin)}, "subscription": { "enabled": true, }, }, }`,
		);
		const tools = new Map<string, ToolDefinition>();
		const host: Pick<ExtensionAPI, "registerTool"> = {
			registerTool(tool) {
				tools.set(tool.name, tool as unknown as ToolDefinition);
			},
		};
		registerSubscriptionTools(host, root);
		const taskTool = tools.get("antigravity_acp_task");
		if (taskTool === undefined) throw new Error("expected antigravity_acp_task tool");
		const res = await taskTool.execute(
			"call-1",
			{ task: "Do work", model: "gemini-4-carbon" },
			undefined,
			undefined,
			{ cwd: root } as never,
		);
		const textBlock = res.content[0];
		expect(textBlock?.type).toBe("text");
		const parsed = JSON.parse(textBlock?.type === "text" ? textBlock.text : "{}");
		expect(parsed).toEqual({
			model: "gemini-4-carbon",
			thought_level: "high",
			text: "verified body",
			stopReason: "end_turn",
		});
		expect(res.details).toEqual(parsed);
	});
});
