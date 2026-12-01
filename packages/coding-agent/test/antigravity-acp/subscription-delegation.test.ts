import { chmodSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runSubscriptionSession } from "../../src/core/extensions/builtin/antigravity-acp/subscription-session.ts";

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

function executable(mode = "ok"): string {
	const root = directory();
	const path = join(root, "agy.cjs");
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const mode = ${JSON.stringify(mode)};
const cwd = process.cwd();
fs.writeFileSync(${JSON.stringify(join(root, "cwd"))}, cwd);
let model = "eligible";
let thought = "low";
let pending;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const config = () => [
 { id: "model", currentValue: model, options: [{value:"eligible",name:"Eligible"}, {value:"orchestrator",name:"Orchestrator"}, {value:"carbon",name:"Carbon"}] },
 ...(mode === "no-thought" || model === "orchestrator" ? [] : [{ id: "thought_level", currentValue: thought, options: [{value:"low"}, {value:"medium"}, {value:"xhigh"}] }])
];
readline.createInterface({input:process.stdin}).on("line", (line) => {
 const msg = JSON.parse(line);
 if (!msg.method) {
  if (msg.result?.outcome?.outcome !== "cancelled") process.exit(9);
  send({id:pending, result:{stopReason:"end_turn"}});
  return;
 }
 const {id, method, params} = msg;
 const reply = (result) => send({jsonrpc:"2.0",id,result});
 if (method === "authenticate") process.exit(8);
 if (method === "initialize") return reply({authMethods:[{id:"oauth-personal"},{id:"oauth-business"}]});
 if (method === "session/new") {
  if (mode === "signed-out") return send({id,error:{code:-32000,message:"unauthenticated"}});
  const agent = fs.readFileSync(cwd + "/.agents/agents/senpi-host/agent.md","utf8");
  const controls = ["tools: []", "inheritCustomizations: false", "excludeDefaultComponents: true", 'commandExecutionPolicy: "off"'];
  if (controls.some(c => !agent.includes(c)) || params.mcpServers.length ||
      !process.argv.includes("--include-default-customizations=false") ||
      process.argv.includes("--dangerously-skip-permissions") ||
      process.env.GEMINI_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) process.exit(7);
  return reply({sessionId:"s", models:{availableModels:[{modelId:"eligible-xhigh",name:"Legacy Eligible (XHigh)"}]}, configOptions:config()});
 }
 if (method === "session/set_config_option") {
  if (params.configId === "model") {
   model = mode === "model-mismatch" ? "other" : params.value;
   if (model === "carbon") thought = "medium";
  }
  if (params.configId === "thought_level") {
   thought = mode === "thought-mismatch" ? "low" : params.value;
   if (mode === "model-drift-at-thought") model = "other";
  }
  return reply({configOptions:mode === "missing-readback" ? [] : config()});
 }
 if (method === "session/prompt") {
  fs.writeFileSync(${JSON.stringify(join(root, "prompted"))}, "yes");
  if (mode === "permission") {
   pending = id;
   return send({id:"permission",method:"session/request_permission",params:{toolCall:{name:"shell"},options:[{optionId:"allow",kind:"allow_once"}]}});
  }
  if (mode === "abort") return;
  if (mode === "turn-drift") send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"other"}]}}});
  send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"finished"}}}});
  return reply({stopReason:mode === "cancelled" ? "cancelled" : "end_turn"});
 }
});
`,
	);
	chmodSync(path, 0o700);
	return path;
}

describe("official ACP delegation wire contract", () => {
	test("refuses disabled execution before resolving any executable", async () => {
		await expect(runSubscriptionSession({ executable: "/missing", settings: {} })).rejects.toThrow(
			"explicit global subscription opt-in",
		);
	});

	test("lists only the ambient account catalog with private restricted sessions", async () => {
		vi.stubEnv("GEMINI_API_KEY", "must-not-inherit");
		vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/must-not-inherit");
		const path = executable();
		const result = await runSubscriptionSession({ executable: path, settings: { enabled: true } });
		expect(result.models).toEqual([
			{ id: "eligible", label: "Eligible" },
			{ id: "orchestrator", label: "Orchestrator" },
			{ id: "carbon", label: "Carbon" },
		]);
		expect(result.thought_level).toEqual({ currentValue: "low", values: ["low", "medium", "xhigh"] });
		const cwd = readFileSync(join(path, "..", "cwd"), "utf8");
		expect(() => readFileSync(join(cwd, ".agents", "agents", "senpi-host", "agent.md"))).toThrow();
	});

	test.each(["ok", "permission"])("completes a whole task with verified controls in %s mode", async (mode) => {
		const result = await runSubscriptionSession({
			executable: executable(mode),
			settings: { enabled: true },
			task: { task: "Solve using supplied context", model: "eligible", thought_level: "xhigh" },
		});
		expect(result).toEqual({
			model: "eligible",
			thought_level: "xhigh",
			stopReason: "end_turn",
			text: mode === "permission" ? "" : "finished",
		});
	});

	test("delegates a full turn when the selected model has no thought control", async () => {
		const result = await runSubscriptionSession({
			executable: executable("no-thought"),
			settings: { enabled: true },
			task: { task: "task", model: "eligible" },
		});
		expect(result).toEqual({ model: "eligible", text: "finished", stopReason: "end_turn" });
	});

	test("uses post-switch readback for omitted thought_level instead of leaking initial model options", async () => {
		const orchestratorResult = await runSubscriptionSession({
			executable: executable("ok"),
			settings: { enabled: true },
			task: { task: "task", model: "orchestrator" },
		});
		expect(orchestratorResult).toEqual({ model: "orchestrator", text: "finished", stopReason: "end_turn" });

		const carbonResult = await runSubscriptionSession({
			executable: executable("ok"),
			settings: { enabled: true },
			task: { task: "task", model: "carbon" },
		});
		expect(carbonResult).toEqual({
			model: "carbon",
			thought_level: "medium",
			text: "finished",
			stopReason: "end_turn",
		});
	});

	test("rejects a requested thought level when the model has no thought control", async () => {
		await expect(
			runSubscriptionSession({
				executable: executable("no-thought"),
				settings: { enabled: true },
				task: { task: "task", model: "eligible", thought_level: "xhigh" },
			}),
		).rejects.toThrow("unsupported thought_level");
	});

	test.each(["model-mismatch", "thought-mismatch", "missing-readback", "model-drift-at-thought"])(
		"refuses to prompt after %s",
		async (mode) => {
			const path = executable(mode);
			await expect(
				runSubscriptionSession({
					executable: path,
					settings: { enabled: true },
					task: { task: "task", model: "eligible", thought_level: "xhigh" },
				}),
			).rejects.toThrow("readback mismatch");
			expect(() => readFileSync(join(path, "..", "prompted"))).toThrow();
		},
	);

	test.each([
		{ model: "other", thought_level: "xhigh", error: "account-eligible" },
		{ model: "eligible", thought_level: "max", error: "unsupported thought_level" },
	])("refuses unadvertised model or thought control $error", async ({ model, thought_level, error }) => {
		const path = executable();
		await expect(
			runSubscriptionSession({
				executable: path,
				settings: { enabled: true },
				task: { task: "task", model, thought_level },
			}),
		).rejects.toThrow(error);
		expect(() => readFileSync(join(path, "..", "prompted"))).toThrow();
	});

	test.each(["turn-drift", "cancelled"])("fails rather than claiming success after %s", async (mode) => {
		await expect(
			runSubscriptionSession({
				executable: executable(mode),
				settings: { enabled: true },
				task: { task: "task", model: "eligible", thought_level: "xhigh" },
			}),
		).rejects.toThrow(mode === "turn-drift" ? "controls changed" : "did not complete");
	});

	test("reports unavailable account with RPC detail and local sign-in hint without authenticating", async () => {
		await expect(
			runSubscriptionSession({
				executable: executable("signed-out"),
				settings: { enabled: true },
			}),
		).rejects.toThrow(/unauthenticated.*sign in locally with agy/);
	});

	test("refuses a pre-aborted caller before starting a process", async () => {
		const controller = new AbortController();
		controller.abort(new Error("caller cancelled"));
		await expect(
			runSubscriptionSession({
				executable: "/missing",
				settings: { enabled: true },
				signal: controller.signal,
			}),
		).rejects.toThrow("caller cancelled");
	});

	test("aborts an active prompt and removes its private workspace", async () => {
		const path = executable("abort");
		const controller = new AbortController();
		const watcher = watch(join(path, ".."), (_event, name) => {
			if (name === "prompted") controller.abort(new Error("active cancellation"));
		});
		try {
			await expect(
				runSubscriptionSession({
					executable: path,
					settings: { enabled: true },
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3_000)]),
					task: { task: "task", model: "eligible", thought_level: "xhigh" },
				}),
			).rejects.toThrow("active cancellation");
			const cwd = readFileSync(join(path, "..", "cwd"), "utf8");
			expect(() => readFileSync(join(cwd, ".agents", "agents", "senpi-host", "agent.md"))).toThrow();
		} finally {
			watcher.close();
		}
	});
});
