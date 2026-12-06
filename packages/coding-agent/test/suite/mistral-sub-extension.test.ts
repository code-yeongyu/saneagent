import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import "@earendil-works/pi-ai/compat";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Model,
	type Tool,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentDir } from "../../src/config.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	MISTRAL_SUB_AUTH_SOURCE,
	resolveMistralSubAmbient,
} from "../../src/core/extensions/builtin/mistral-sub/auth.ts";
import { MISTRAL_SUB_PROVIDER_ID, registerMistralSub } from "../../src/core/extensions/builtin/mistral-sub/index.ts";
import { MISTRAL_SUB_MODELS } from "../../src/core/extensions/builtin/mistral-sub/models.ts";
import { activeTools, buildTask, renderConversation } from "../../src/core/extensions/builtin/mistral-sub/prompt.ts";
import {
	firstCorrection,
	isWastedReply,
	EMPTY_REPLY_CORRECTION,
	MALFORMED_ARGUMENTS_CORRECTION,
	parseToolCalls,
	parseToolReply,
	TOOL_PROTOCOL_CORRECTIONS,
} from "../../src/core/extensions/builtin/mistral-sub/protocol.ts";
import {
	DEFAULT_MISTRAL_SUB_BUDGET,
	resolveMistralSubAgent,
	streamMistralSub,
	type MistralSubBudget,
} from "../../src/core/extensions/builtin/mistral-sub/stream.ts";
import {
	ensureVibeHome,
	isExecutableFile,
	resolveVibeAcp,
	VibeAcpNotInstalledError,
	vibeConfigToml,
	vibeCredentialStore,
	vibeHomeFor,
	vibeServer,
} from "../../src/core/extensions/builtin/mistral-sub/vibe.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { ProviderConfigInput } from "../../src/core/provider-composer.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";

const FIXTURE = join(import.meta.dirname, "../fixtures/fake-acp-agent.mjs");
const MODEL_ID = "mistral-large-4-0";
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeExecutable(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o755 });
	chmodSync(path, 0o755);
}

/**
 * A `vibe-acp` stand-in the lane spawns like the real binary: it records the home and key it
 * was given plus one line per spawn, then runs the fixture in `mode` on the same stdio.
 */
function fakeVibeAcp(
	mode: string,
	script?: string,
	closeReceipt?: string,
): { bin: string; envLog: string; spawnLog: string } {
	const dir = tempDir("mistral-sub-vibe-");
	const envLog = join(dir, "env.txt");
	const spawnLog = join(dir, "spawns.txt");
	const bin = join(dir, "vibe-acp.mjs");
	writeExecutable(
		bin,
		[
			`#!${process.execPath}`,
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			`appendFileSync(${JSON.stringify(envLog)}, (process.env.VIBE_HOME ?? "-") + "\\n" + (process.env.MISTRAL_API_KEY ?? "-") + "\\n");`,
			`process.env.FAKE_ACP_MODE = ${JSON.stringify(mode)};`,
			...(script === undefined ? [] : [`process.env.FAKE_ACP_SCRIPT = ${JSON.stringify(script)};`]),
			...(closeReceipt === undefined
				? []
				: [`process.env.FAKE_ACP_CLOSE_RECEIPT = ${JSON.stringify(closeReceipt)};`]),
			`await import(${JSON.stringify(pathToFileURL(FIXTURE).href)});`,
			"",
		].join("\n"),
	);
	return { bin, envLog, spawnLog };
}

function spawnCount(log: string): number {
	return existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line === "spawn").length
		: 0;
}

function fakeModel(id: string = MODEL_ID): Model<Api> {
	return {
		id,
		name: id,
		api: MISTRAL_SUB_PROVIDER_ID,
		provider: MISTRAL_SUB_PROVIDER_ID,
		baseUrl: MISTRAL_SUB_PROVIDER_ID,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 8_192,
	} as Model<Api>;
}

const READ: Tool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as Tool;
const BASH: Tool = {
	name: "bash",
	description: "Run a shell command",
	parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
} as Tool;
const TOOLS: Tool[] = [READ, BASH];
const EVAL: Tool = {
	name: "eval",
	description: "Run a code cell",
	parameters: {
		type: "object",
		properties: { language: { type: "string" }, code: { type: "string" } },
		required: ["language", "code"],
	},
} as Tool;

function userContext(text: string, tools: Tool[] = TOOLS) {
	return normalizeContext({
		systemPrompt: "You are a test assistant.",
		tools,
		messages: [{ role: "user", content: text, timestamp: 0 }],
	});
}

/** Every event of a lane turn in arrival order, with the message it settled on. */
async function collect(
	stream: AssistantMessageEventStream,
): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage | undefined }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const last = events.at(-1);
	return { events, message: last?.type === "done" ? last.message : last?.type === "error" ? last.error : undefined };
}

function thinkingOf(events: readonly AssistantMessageEvent[]): string {
	return events
		.filter(
			(event): event is Extract<AssistantMessageEvent, { type: "thinking_delta" }> =>
				event.type === "thinking_delta",
		)
		.map((event) => event.delta)
		.join("");
}

function scriptFile(lines: string[]): string {
	const script = join(tempDir("mistral-sub-script-"), "reply.txt");
	writeFileSync(script, `${lines.join("\n")}\n`);
	return script;
}

/** Stubs the lane's environment onto a fake vibe-acp, a temp Vibe home with no login, and a dummy key. */
function stubLane(fake: ReturnType<typeof fakeVibeAcp>): void {
	vi.stubEnv("MISTRAL_VIBE_ACP_BIN", fake.bin);
	vi.stubEnv("VIBE_HOME", join(tempDir("mistral-sub-vibe-home-"), "home"));
	vi.stubEnv("MISTRAL_API_KEY", "test-key-not-real");
}

function capturedRegistration(): { providerId: string; config: ProviderConfigInput } {
	const registrations: Array<{ providerId: string; config: ProviderConfigInput }> = [];
	registerMistralSub({
		registerProvider: (providerId: string, config: ProviderConfigInput) => registrations.push({ providerId, config }),
	} as unknown as ExtensionAPI);
	const registration = registrations[0];
	if (registration === undefined) throw new Error("mistral-sub registered no provider");
	return registration;
}

beforeEach(() => {
	vi.stubEnv("SENPI_CODING_AGENT_DIR", tempDir("mistral-sub-agent-test-"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("mistral-sub locator and homes", () => {
	it("resolves vibe-acp from the override as given, else the first executable on PATH", async () => {
		const dir = tempDir("mistral-sub-path-");
		const real = join(dir, "vibe-acp");
		writeExecutable(real, "#!/bin/sh\nexit 0\n");
		writeFileSync(join(dir, "plain"), "not executable\n");
		const env: Record<string, string | undefined> = {
			MISTRAL_VIBE_ACP_BIN: undefined,
			PATH: `${join(dir, "missing")}:${dir}`,
		};
		const lookup = (platform?: NodeJS.Platform) =>
			resolveVibeAcp({ env: (name) => env[name], isExecutableFile, platform });
		expect(await lookup()).toBe(real);
		env.MISTRAL_VIBE_ACP_BIN = "/opt/vibe/bin/vibe-acp";
		expect(await lookup()).toBe("/opt/vibe/bin/vibe-acp");
		env.MISTRAL_VIBE_ACP_BIN = "  ";
		chmodSync(real, 0o644);
		expect(await lookup()).toBeUndefined();
		expect(await lookup("win32")).toBeUndefined();
		writeExecutable(join(dir, "vibe-acp.exe"), "@echo off\n");
		expect(await lookup("win32")).toBe(join(dir, "vibe-acp.exe"));
	});

	it("gives each model its own home under the agent dir and pins it from the start", () => {
		expect(vibeHomeFor("/agents", "deepseek-v4-1-flash-1017")).toBe("/agents/mistral-sub/deepseek-v4-1-flash-1017");
		expect(vibeHomeFor("/agents", "vendor/model")).toBe("/agents/mistral-sub/vendor%2Fmodel");
		expect(vibeConfigToml('weird "model"')).toBe('active_model = "weird \\"model\\""\ndisabled_tools = ["*"]\n');
	});

	it("creates a home with its pin and a login link, rewriting only what differs and refusing an unrelated login entry", () => {
		const agentDir = tempDir("mistral-sub-agent-");
		const store = join(tempDir("mistral-sub-store-"), ".env");
		writeFileSync(store, "MISTRAL_API_KEY=from-the-store\n");
		const home = vibeHomeFor(agentDir, MODEL_ID);
		ensureVibeHome(home, vibeConfigToml(MODEL_ID), store);
		expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(vibeConfigToml(MODEL_ID));
		expect(readlinkSync(join(home, ".env"))).toBe(store);
		// A matching pin is not rewritten: a read-only config would make the write throw.
		chmodSync(join(home, "config.toml"), 0o444);
		expect(() => ensureVibeHome(home, vibeConfigToml(MODEL_ID), store)).not.toThrow();
		chmodSync(join(home, "config.toml"), 0o600);
		ensureVibeHome(home, vibeConfigToml("other-model"), store);
		expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(vibeConfigToml("other-model"));

		const stale = vibeHomeFor(agentDir, "stale");
		mkdirSync(stale, { recursive: true });
		symlinkSync("/nowhere/at/all", join(stale, ".env"));
		expect(() => ensureVibeHome(stale, vibeConfigToml("stale"), store)).toThrow(/different Vibe login/);
		expect(readlinkSync(join(stale, ".env"))).toBe("/nowhere/at/all");

		const keyOnly = vibeHomeFor(agentDir, "key-only");
		ensureVibeHome(keyOnly, vibeConfigToml("key-only"), undefined);
		expect(existsSync(join(keyOnly, ".env"))).toBe(false);
	});

	it("refuses a different login store for an existing model home", () => {
		const home = vibeHomeFor(tempDir("mistral-sub-profile-"), MODEL_ID);
		const first = join(tempDir("mistral-sub-a-"), ".env");
		const second = join(tempDir("mistral-sub-b-"), ".env");
		writeFileSync(first, "");
		writeFileSync(second, "");
		ensureVibeHome(home, vibeConfigToml(MODEL_ID), first);
		expect(() => ensureVibeHome(home, vibeConfigToml(MODEL_ID), second)).toThrow(/different Vibe login/);
		expect(readlinkSync(join(home, ".env"))).toBe(first);
	});

	it("resolves a relative VIBE_HOME before linking its credential store", () => {
		expect(vibeCredentialStore((name) => (name === "VIBE_HOME" ? "profile" : undefined))).toBe(
			resolve("profile", ".env"),
		);
	});

	it("reads the login store from VIBE_HOME, else ~/.vibe", () => {
		expect(
			vibeCredentialStore((name) => (name === "VIBE_HOME" ? "/vibe/homes/edu" : undefined), "/home/tester"),
		).toBe("/vibe/homes/edu/.env");
		expect(vibeCredentialStore(() => undefined, "/home/tester")).toBe("/home/tester/.vibe/.env");
		expect(vibeCredentialStore((name) => (name === "VIBE_HOME" ? "  " : undefined), "/home/tester")).toBe(
			"/home/tester/.vibe/.env",
		);
	});

	it("spawns vibe-acp under the model's home with the safe base env, refusing permission requests", () => {
		expect(
			vibeServer({ bin: "/bin/vibe-acp", home: "/agents/mistral-sub/m", modelId: "m", apiKey: "k" }),
		).toMatchObject({
			name: "mistral-sub:m",
			scope: "global",
			command: ["/bin/vibe-acp"],
			env: { VIBE_HOME: "/agents/mistral-sub/m", MISTRAL_API_KEY: "k" },
			permission: "reject",
			enabled: true,
		});
		expect(vibeServer({ bin: "/bin/vibe-acp", home: "/h", modelId: "m" }).env).toEqual({ VIBE_HOME: "/h" });
	});

	it("fails before creating a home when the binary is missing and forwards an environment key", async () => {
		const env: Record<string, string | undefined> = { PATH: tempDir("mistral-sub-empty-") };
		const agentDir = tempDir("mistral-sub-agent-");
		await expect(resolveMistralSubAgent(MODEL_ID, (name) => env[name], agentDir)).rejects.toBeInstanceOf(
			VibeAcpNotInstalledError,
		);
		await expect(resolveMistralSubAgent(MODEL_ID, (name) => env[name], agentDir)).rejects.toThrow(
			/MISTRAL_VIBE_ACP_BIN/,
		);

		expect(existsSync(join(agentDir, "mistral-sub"))).toBe(false);
		env.MISTRAL_VIBE_ACP_BIN = fakeVibeAcp("happy").bin;
		env.VIBE_HOME = tempDir("mistral-sub-vibe-home-");
		env.MISTRAL_API_KEY = "test-key-not-real";
		const agent = await resolveMistralSubAgent(MODEL_ID, (name) => env[name], agentDir);
		expect(agent.home).toBe(vibeHomeFor(agentDir, MODEL_ID));
		expect(agent.server.env).toEqual({ VIBE_HOME: agent.home, MISTRAL_API_KEY: "test-key-not-real" });
	});
});

describe("mistral-sub registration and availability", () => {
	it("is available through ambient auth only while vibe-acp is found", async () => {
		const ctx = {
			env: async (name: string) => process.env[name],
			fileExists: async (path: string) => existsSync(path),
		};
		vi.stubEnv("MISTRAL_VIBE_ACP_BIN", undefined);
		vi.stubEnv("PATH", "");
		expect(await resolveMistralSubAmbient({ ctx, signal: new AbortController().signal })).toBeUndefined();
		vi.stubEnv("MISTRAL_VIBE_ACP_BIN", fakeVibeAcp("happy").bin);
		expect(await resolveMistralSubAmbient({ ctx, signal: new AbortController().signal })).toEqual({
			auth: {},
			source: MISTRAL_SUB_AUTH_SOURCE,
			ambient: true,
		});
	});

	it("registers a local-only, non-fallback provider available through ambient auth with its catalog", async () => {
		const { providerId, config } = capturedRegistration();
		expect(providerId).toBe(MISTRAL_SUB_PROVIDER_ID);
		expect(config.api).toBe(MISTRAL_SUB_PROVIDER_ID);
		expect(config.localOnly).toBe(true);
		expect(config.fallbackEligible?.()).toBe(false);
		expect(config.models?.map((model) => model.id)).toEqual(MISTRAL_SUB_MODELS.map((model) => model.id));

		vi.stubEnv("MISTRAL_VIBE_ACP_BIN", fakeVibeAcp("happy").bin);
		const runtime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		await runtime.registerProvider(providerId, config);
		await runtime.refresh({ allowNetwork: false });
		expect(runtime.getProviderAuthStatus(MISTRAL_SUB_PROVIDER_ID)).toMatchObject({ configured: true, ambient: true });
		expect(
			runtime
				.getAvailableSnapshot()
				.filter((model) => model.provider === providerId)
				.map((model) => model.id),
		).toEqual(MISTRAL_SUB_MODELS.map((model) => model.id));
	});

	it("stays unavailable without vibe-acp, through the registered provider", async () => {
		vi.stubEnv("MISTRAL_VIBE_ACP_BIN", undefined);
		vi.stubEnv("PATH", "");
		const { providerId, config } = capturedRegistration();
		const runtime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		await runtime.registerProvider(providerId, config);
		await runtime.refresh({ allowNetwork: false });
		expect(runtime.getProviderAuthStatus(MISTRAL_SUB_PROVIDER_ID)).toMatchObject({ configured: false });
		expect(runtime.getAvailableSnapshot().some((model) => model.provider === MISTRAL_SUB_PROVIDER_ID)).toBe(false);
	});
});

describe("mistral-sub prompt rendering", () => {
	it("narrows the declared tools to the active names", () => {
		const narrowed = normalizeContext({
			systemPrompt: "p",
			tools: TOOLS,
			messages: [{ role: "user", content: "hi", timestamp: 0 }],
			activeToolNames: ["bash"],
		});
		expect(activeTools(narrowed).map((tool) => tool.name)).toEqual(["bash"]);
		expect(activeTools(userContext("hi")).map((tool) => tool.name)).toEqual(["read", "bash"]);
	});

	it("replays the transcript by role, skipping system messages and marking images", () => {
		const rendered = renderConversation(
			normalizeContext({
				systemPrompt: "ignored",
				messages: [
					{ role: "user", content: "first question", timestamp: 1 },
					{
						role: "assistant",
						content: [
							{ type: "text", text: "looking" },
							{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.py" } },
						],
						api: "x",
						provider: "x",
						model: "m",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "c1",
						toolName: "read",
						content: [{ type: "text", text: "contents" }],
						isError: false,
						timestamp: 3,
					},
					{
						role: "toolResult",
						toolCallId: "c2",
						toolName: "bash",
						content: [{ type: "text", text: "boom" }],
						isError: true,
						timestamp: 4,
					},
					{
						role: "user",
						content: [
							{ type: "text", text: "see this" },
							{ type: "image", data: "AAAA", mimeType: "image/png" },
						],
						timestamp: 5,
					},
				],
			}).messages,
		);
		expect(rendered.text).toBe(
			[
				"user: first question",
				"assistant: looking",
				'assistant tool call read {"path":"a.py"}',
				"tool result for read: contents",
				"tool result for bash (error): boom",
				"user: see this\n[image attached]",
			].join("\n\n"),
		);
		expect(rendered.lastRole).toBe("user");
		expect(renderConversation(userContext("hi").messages).lastRole).toBe("user");
	});

	it("builds the task around the system prompt, declared tools, and history", () => {
		const fromUser = buildTask("Be terse.", { text: "user: hello", lastRole: "user" }, TOOLS);
		expect(fromUser.startsWith("Be terse.\n\n---\n\n<tools>\n")).toBe(true);
		expect(fromUser).toContain("- name: read\n  description: Read a file\n  parameters: ");
		expect(fromUser).toContain("<conversation_history>\nuser: hello\n</conversation_history>");

		const fromTools = buildTask(undefined, { text: "tool result for read: x", lastRole: "toolResult" }, []);
		expect(fromTools.startsWith("You are a helpful assistant.\n\n---\n\n<conversation_history>")).toBe(true);
		expect(fromTools).toContain("<conversation_history>\ntool result for read: x\n</conversation_history>");
		expect(fromTools).not.toContain("<tools>");
		expect(buildTask("p", { text: "", lastRole: "user" }, [])).toContain(
			"<conversation_history>\n(empty conversation)\n</conversation_history>",
		);
	});
});

describe("mistral-sub TOOL_CALL protocol", () => {
	it("parses named calls, inline after a sentence end, in order with distinct ids", () => {
		const calls = parseToolCalls('Checking.TOOL_CALL read {"path":"a.py"}\nTOOL_CALL bash {"command":"ls"}', TOOLS);
		expect(calls.map((call) => call.name)).toEqual(["read", "bash"]);
		expect(calls.map((call) => call.arguments)).toEqual([{ path: "a.py" }, { command: "ls" }]);
		expect(calls[0].id).toMatch(/^call-[0-9a-f]{8}-1$/);
		expect(calls[1].id).toMatch(/^call-[0-9a-f]{8}-2$/);
	});

	it("accepts the bare form only for a declared tool, and a nameless call when a name field resolves", () => {
		expect(parseToolCalls('read {"path":"calc.py"}', TOOLS)).toMatchObject([
			{ name: "read", arguments: { path: "calc.py" } },
		]);
		expect(parseToolCalls('foobar {"x":1}', TOOLS)).toEqual([]);
		// The bare form never rewrites bash to eval: only a tool declared under that exact name.
		expect(parseToolCalls('bash {"command":"ls"}', [READ, EVAL])).toEqual([]);
		expect(parseToolCalls('I can run read {"path":"a.py"} now', TOOLS)).toEqual([]);

		const bash = parseToolCalls('TOOL_CALL {"type": "bash", "command": "cd /x && ls"}', [READ, EVAL]);
		expect(bash).toHaveLength(1);
		expect(bash[0].name).toBe("eval");
		expect(String(bash[0].arguments.code)).toContain('tool.bash({ command: "cd /x && ls" })');
		expect(parseToolCalls('TOOL_CALL {"type": "bash", "command": "ls"}', TOOLS)).toMatchObject([
			{ name: "bash", arguments: { command: "ls" } },
		]);
		expect(parseToolCalls('TOOL_CALL {"name": "read", "path": "a.py"}', TOOLS)).toMatchObject([
			{ name: "read", arguments: { path: "a.py" } },
		]);
		expect(parseToolCalls('TOOL_CALL {"type": "tool_use", "tool": "read", "path": "a.py"}', TOOLS)).toMatchObject([
			{ name: "read", arguments: { path: "a.py" } },
		]);
		expect(parseToolCalls('TOOL_CALL {"type": "image_gen", "prompt": "x"}', TOOLS)).toEqual([]);
		expect(parseToolCalls('TOOL_CALL {"type": "bash", "cmd": {"nested": true}}', [READ, EVAL])).toEqual([]);
	});

	it("rewrites argument aliases the models reach for", () => {
		expect(parseToolCalls('TOOL_CALL read {"file_path":"a.py"}', TOOLS)[0].arguments).toEqual({ path: "a.py" });
		expect(parseToolCalls('TOOL_CALL read {"filename":"a.py"}', TOOLS)[0].arguments).toEqual({ path: "a.py" });
	});

	it("yields no call for malformed arguments or an undeclared tool, and tells the two apart", () => {
		const malformed = 'TOOL_CALL bash {"command":"grep -rn "x" . && ls"}';
		expect(parseToolCalls(malformed, TOOLS)).toEqual([]);
		expect(parseToolReply(malformed, []).malformed).toBe(true);
		const undeclared = 'TOOL_CALL image_gen {"prompt":"x"}';
		expect(parseToolCalls(undeclared, TOOLS)).toEqual([]);
		expect(parseToolReply(undeclared, []).malformed).toBe(false);
		expect(parseToolReply('TOOL_CALL read {"path":"a.py"}', []).malformed).toBe(false);
	});

	it("preserves bare JSON prose that names no active tool", () => {
		expect(parseToolReply('return {"ok":true}', TOOLS).text).toBe('return {"ok":true}');
	});

	it("classifies an introduced but truncated tool argument as malformed JSON", () => {
		const parsed = parseToolReply('TOOL_CALL read {"path":', TOOLS);
		expect(parsed.malformed).toBe(true);
		expect(firstCorrection(parsed)).toBe(MALFORMED_ARGUMENTS_CORRECTION);
	});

	it("strips call lines of every shape from the visible text and keeps the prose", () => {
		expect(
			parseToolReply(
				'Looking at it.\nTOOL_CALL read {"path":"a.py"}\nread {"path":"b.py"}\nTOOL_CALL {"type": "read", "path": "c.py"}',
				TOOLS,
			).text,
		).toBe("Looking at it.");
		expect(parseToolReply("Just prose.", TOOLS).text).toBe("Just prose.");
	});

	it("classifies a reply as wasted only when the host can act on nothing in it", () => {
		const judge = (reply: string, lastRole = "user", agentToolCalls = 0, tools: readonly Tool[] = TOOLS) =>
			isWastedReply(parseToolReply(reply, tools), { tools, lastRole, agentToolCalls });
		expect(judge("")).toBe(true);
		expect(judge("The timeout is 4500 ms.")).toBe(false);
		expect(judge("I read this as a lookup: I need the value. I'll stop when I have it.")).toBe(true);
		expect(judge("I'll read the file now.")).toBe(true);
		expect(judge("Let me check the tests first.")).toBe(true);
		expect(judge('TOOL_CALL read {"path":"a.py"}')).toBe(false);
		expect(judge('Tool execution denied by approval policy.\nTOOL_CALL read {"path":"a.py"}')).toBe(false);
		expect(judge("Tool execution denied by approval policy.")).toBe(true);
		expect(judge('TOOL_CALL image_gen {"prompt":"x"}')).toBe(true);
		expect(judge("I found the task: rename fish to load. I'll locate all occurrences first.")).toBe(true);
		expect(judge("Task complete: renamed 3 occurrences.")).toBe(false);
		expect(judge("I have all three files read; applying the rename edits now.", "toolResult", 1)).toBe(true);
		expect(judge("I have all three files read; applying the rename edits now.", "toolResult", 0)).toBe(false);
		expect(judge("The files are tiny, so I rewrote them with write.", "toolResult", 1)).toBe(true);
		expect(judge("The files are tiny, so I rewrote them with write.", "toolResult", 0)).toBe(false);
		expect(judge("settings.net holds the value: following the import.", "toolResult")).toBe(true);
		expect(judge("settings.net holds the value: following the import.", "user")).toBe(false);
		expect(judge("The timeout is 4500 ms.", "toolResult", 1)).toBe(false);
		expect(judge("I'll read the file now.", "user", 0, [])).toBe(false);
	});

	it("names the defect the wasted reply had in the first correction", () => {
		const correction = (reply: string) => firstCorrection(parseToolReply(reply, TOOLS));
		expect(correction("")).toBe(EMPTY_REPLY_CORRECTION);
		expect(correction(" \n")).toBe(EMPTY_REPLY_CORRECTION);
		expect(correction('TOOL_CALL bash {"command":"grep -rn "x" . && ls"}')).toBe(MALFORMED_ARGUMENTS_CORRECTION);
		expect(correction("I'll read the file now.")).toBe(TOOL_PROTOCOL_CORRECTIONS[0]);
		expect(correction('TOOL_CALL image_gen {"prompt":"x"}')).toBe(TOOL_PROTOCOL_CORRECTIONS[0]);
	});
});

describe("mistral-sub turn", () => {
	it("reaps the child and withholds a host call when aborted during session close", async () => {
		const dir = tempDir("mistral-sub-close-");
		const receipt = join(dir, "close");
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", 'TOOL_CALL read {"path":"notes.md"}']), receipt);
		stubLane(fake);
		const controller = new AbortController();
		const watcher = watch(dir, (_event, filename) => {
			if (filename === "close") controller.abort();
		});
		try {
			const { events, message } = await collect(
				streamMistralSub(fakeModel(), userContext("read notes.md"), {
					signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3_000)]),
				}),
			);
			expect(controller.signal.aborted).toBe(true);
			expect(spawnCount(fake.spawnLog)).toBe(1);
			const pid = Number(readFileSync(receipt, "utf8"));
			expect(pid).toBeGreaterThan(0);
			expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
			expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
			expect(message?.content.map((block) => block.type)).toEqual(["thinking"]);
			expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
		} finally {
			watcher.close();
		}
	});

	it("redacts an echoed credential before progress or final content leaves the stream", async () => {
		const marker = "qa-canary-qa";
		const fake = fakeVibeAcp(
			"scripted",
			scriptFile([
				"@reply",
				"@thought prefix " + marker.slice(0, 5),
				"@thought " + marker.slice(5),
				"@thought " + marker.slice(2) + " suffix",
				"Ready. " + marker,
			]),
		);
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", marker);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("stop");
		expect(JSON.stringify(events)).not.toContain(marker);
		expect(thinkingOf(events)).toContain("prefix [REDACTED] suffix");
		expect(message?.content).toContainEqual({ type: "text", text: "Ready. [REDACTED]" });
	});

	it("redacts decoded credential echoes in host tool arguments before emitting them", async () => {
		const marker = "qa-canary-qa";
		const fake = fakeVibeAcp(
			"scripted",
			scriptFile([
				"@reply",
				'TOOL_CALL read {"path":"\\u0071a-canary-qa","nested":[{"\\u0071a-canary-qa":"\\u0071a-canary-qa"}]}',
			]),
		);
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", marker);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("toolUse");
		expect(JSON.stringify(events)).not.toContain(marker);
		expect(message?.content?.at(-1)).toMatchObject({
			type: "toolCall",
			name: "read",
			arguments: { path: "[REDACTED]", nested: [{ "[REDACTED]": "[REDACTED]" }] },
		});
	});

	it("pins the model and the turn cap before the prompt, under the model's home, with the key forwarded", async () => {
		const fake = fakeVibeAcp("config");
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("list the files")));
		expect(message?.stopReason).toBe("stop");
		const reply = "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n";
		expect(message?.content).toEqual([
			{ type: "thinking", thinking: `[vibe reply] ${reply}` },
			{ type: "text", text: reply.trim() },
		]);
		expect(message?.usage).toMatchObject({ input: 11, output: 4, totalTokens: 15 });
		expect(events.map((event) => event.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		const home = vibeHomeFor(getAgentDir(), MODEL_ID);
		expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(vibeConfigToml(MODEL_ID));
		expect(existsSync(join(home, ".env"))).toBe(false);
		expect(readFileSync(fake.envLog, "utf8")).toBe(`${home}\ntest-key-not-real\n`);
		expect(process.env.VIBE_HOME).not.toBe(home);
	});

	it("fails the turn with the agent's own refusal when the model pin is refused, before any prompt", async () => {
		const fake = fakeVibeAcp("config-refuse");
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel("vendor/unknown-model"), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toContain("Unknown model: vendor/unknown-model");
		expect(spawnCount(fake.spawnLog)).toBe(1);
		expect(thinkingOf(events)).toBe("");
	});

	it("reports Vibe's authentication refusal instead of guessing from local files", async () => {
		const fake = fakeVibeAcp("auth-refuse");
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", undefined);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("error");
		expect(message?.errorMessage).toContain("Vibe authentication required: run vibe --setup");
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});

	it("lets Vibe resolve its login when neither an environment key nor dotenv file exists", async () => {
		const fake = fakeVibeAcp("config");
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", undefined);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("stop");
		expect(spawnCount(fake.spawnLog)).toBe(1);
		expect(message?.content).toContainEqual({
			type: "text",
			text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-",
		});
	});

	it.runIf(process.platform === "linux" && existsSync("/usr/bin/dbus-daemon") && existsSync("/usr/bin/dbus-send"))(
		"lets the Linux Vibe child reach a private session bus without a dotenv file or key",
		async () => {
			const dir = tempDir("mistral-sub-bus-");
			const address = `unix:path=${join(dir, "bus")}`;
			const bus = spawn(
				"/usr/bin/dbus-daemon",
				["--session", "--nofork", "--print-address=1", `--address=${address}`],
				{ stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
			);
			const closed = once(bus, "close");
			try {
				await once(bus.stdout, "data", { signal: AbortSignal.timeout(2_000) });
				const fake = fakeVibeAcp("config");
				const wrapper = join(dir, "vibe-acp");
				writeExecutable(
					wrapper,
					[
						"#!/bin/sh",
						"set -eu",
						'test -n "$DBUS_SESSION_BUS_ADDRESS"',
						"/usr/bin/dbus-send --session --print-reply --reply-timeout=1000 --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.ListNames >/dev/null",
						`test "$XDG_RUNTIME_DIR" = '${dir}'`,
						"if printenv MISTRAL_SUB_UNRELATED >/dev/null; then exit 1; fi",
						`exec '${fake.bin}'`,
						"",
					].join("\n"),
				);
				stubLane({ ...fake, bin: wrapper });
				vi.stubEnv("MISTRAL_API_KEY", undefined);
				vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", address);
				vi.stubEnv("XDG_RUNTIME_DIR", dir);
				vi.stubEnv("MISTRAL_SUB_UNRELATED", "should-not-be-forwarded");
				const { message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
				expect(message?.stopReason).toBe("stop");
				expect(message?.content).toContainEqual({
					type: "text",
					text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-",
				});
			} finally {
				bus.kill();
				await closed;
			}
		},
	);

	it("links the Vibe login store into the home when there is one and no key in the environment", async () => {
		const fake = fakeVibeAcp("config");
		vi.stubEnv("MISTRAL_VIBE_ACP_BIN", fake.bin);
		const vibeHome = tempDir("mistral-sub-vibe-home-");
		const store = join(vibeHome, ".env");
		writeFileSync(store, "MISTRAL_API_KEY=from-the-store\n");
		vi.stubEnv("VIBE_HOME", vibeHome);
		vi.stubEnv("MISTRAL_API_KEY", undefined);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("stop");
		const home = vibeHomeFor(getAgentDir(), MODEL_ID);
		expect(readlinkSync(join(home, ".env"))).toBe(store);
		expect(readFileSync(fake.envLog, "utf8")).toBe(`${home}\n-\n`);
	});

	it("corrects a reply that announced work instead of a TOOL_CALL line and settles on the corrected reply", async () => {
		const script = scriptFile([
			"@reply",
			"I'll read the file now.",
			"@reply",
			"@when previous reply contained no TOOL_CALL",
			"I read this as a file read: I need its contents. I'll stop when I have them.",
			'TOOL_CALL read {"path":"notes.md"}',
		]);
		const fake = fakeVibeAcp("scripted", script);
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("what does notes.md say?")));
		expect(message?.stopReason).toBe("toolUse");
		expect(message?.content).toMatchObject([
			{ type: "thinking" },
			{ type: "text", text: "I read this as a file read: I need its contents. I'll stop when I have them." },
			{ type: "toolCall", name: "read", arguments: { path: "notes.md" } },
		]);
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(thinkingOf(events)).toContain("[lane] reply had no usable TOOL_CALL line; correction 1");
	});

	it("names malformed arguments in the first correction and runs the repaired call", async () => {
		const script = scriptFile([
			"@reply",
			"@when arguments were not valid JSON",
			'TOOL_CALL bash {"command":"ls -la"}',
			"@reply",
			'TOOL_CALL bash {"command":"grep -rn "fetch_user" . && ls"}',
		]);
		const fake = fakeVibeAcp("scripted", script);
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("find fetch_user")));
		expect(message?.content?.at(-1)).toMatchObject({
			type: "toolCall",
			name: "bash",
			arguments: { command: "ls -la" },
		});
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(thinkingOf(events)).toContain("[lane] reply had no usable TOOL_CALL line; correction 1");
		expect(MALFORMED_ARGUMENTS_CORRECTION).toContain("arguments were not valid JSON");
	});

	it("ends the turn loudly when every correction still yields no usable call", async () => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", 'TOOL_CALL image_gen {"prompt":"x"}']));
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toMatch(/^mistral-sub: the model replied 5 times without a usable TOOL_CALL line/);
		expect(spawnCount(fake.spawnLog)).toBe(5);
	});

	it.each([
		["a tool denial", "Tool execution denied by approval policy."],
		["a promise with an ellipsis", "Let me check the file..."],
		["a two-sentence plan", "Let me check the file. Then I will run the tests."],
	])("fails when every correction still returns only %s", async (_kind, reply) => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", reply]));
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.stopReason).toBe("error");
		expect(message?.content.map((block) => block.type)).toEqual(["thinking"]);
		expect(spawnCount(fake.spawnLog)).toBe(5);
	});

	it("ends the turn loudly when every reply stays empty", async () => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply"]));
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toMatch(
			/replied 5 times without a usable TOOL_CALL line or an answer \(last reply: ""\)/,
		);
		expect(spawnCount(fake.spawnLog)).toBe(5);
	});

	it.each([
		"Let me explain: the answer is 42 because 6 times 7 equals 42.",
		"Let me explain, six groups of seven make 42.",
		"Let me show the grouping. Six groups of seven make 42.",
	])("settles a complete explanation on its first attempt: %s", async (answer) => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", answer]));
		stubLane(fake);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("What is 6 times 7?")));
		expect(message?.stopReason).toBe("stop");
		expect(message?.content).toMatchObject([{ type: "thinking" }, { type: "text", text: answer }]);
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});

	it("runs only the calls whose tool is active for the request", async () => {
		const fake = fakeVibeAcp(
			"scripted",
			scriptFile(["@reply", 'TOOL_CALL read {"path":"x"}', 'TOOL_CALL bash {"command":"ls"}']),
		);
		stubLane(fake);
		const narrowed = normalizeContext({
			systemPrompt: "You are a test assistant.",
			tools: TOOLS,
			messages: [{ role: "user", content: "go", timestamp: 0 }],
			activeToolNames: ["bash"],
		});
		const { message } = await collect(streamMistralSub(fakeModel(), narrowed));
		expect(message?.stopReason).toBe("toolUse");
		expect(message?.content?.filter((block) => block.type === "toolCall")).toMatchObject([
			{ name: "bash", arguments: { command: "ls" } },
		]);
	});

	it("settles a compact nameless TOOL_CALL as a host tool call without retrying", async () => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", 'TOOL_CALL{"type":"read","path":"notes.md"}']));
		stubLane(fake);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("read notes.md")));
		expect(message?.stopReason).toBe("toolUse");
		expect(message?.content.filter((block) => block.type === "toolCall")).toMatchObject([
			{ name: "read", arguments: { path: "notes.md" } },
		]);
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});

	it("retries a timed-out attempt once with a fresh process, then surfaces the timeout", async () => {
		const fake = fakeVibeAcp("hang");
		stubLane(fake);
		const budget: MistralSubBudget = { attemptDeadlineMs: 300, turnBudgetMs: 10_000, minAttemptMs: 100 };
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go"), undefined, budget));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toMatch(/^ACP task timed out after \d+ms$/);
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(thinkingOf(events)).toContain("[lane] no reply within 0.3 s; retrying once with a fresh vibe process");
	});

	it("starts no further attempt once the turn budget is spent", async () => {
		const fake = fakeVibeAcp("hang");
		stubLane(fake);
		const budget: MistralSubBudget = { attemptDeadlineMs: 300, turnBudgetMs: 360, minAttemptMs: 100 };
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go"), undefined, budget));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toMatch(/0\.36 s turn budget is spent/);
		expect(spawnCount(fake.spawnLog)).toBe(1);
		expect(thinkingOf(events)).not.toContain("retrying once");
	});

	it.each([
		{ mode: "no-init", operation: "initialize", innerTimeout: 10_000 },
		{ mode: "config-stall", operation: "session/set_config_option", innerTimeout: 30_000 },
	])("retries a stalled $operation before the default attempt deadline", async ({ mode, operation, innerTimeout }) => {
		const fake = fakeVibeAcp(mode);
		stubLane(fake);
		const nativeSetTimeout = globalThis.setTimeout;
		const clock = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation((callback, delay, ...args) =>
				nativeSetTimeout(callback, delay === innerTimeout ? 300 : delay, ...args),
			);
		try {
			const { message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
			expect(message?.stopReason).toBe("error");
			expect(spawnCount(fake.spawnLog)).toBe(2);
			expect(message?.errorMessage).toBe(`${operation} timed out after ${innerTimeout}ms`);
		} finally {
			clock.mockRestore();
		}
	});

	it("defaults to bounds that allow a full attempt and its retry under the host's idle bound", () => {
		expect(DEFAULT_MISTRAL_SUB_BUDGET).toMatchObject({
			attemptDeadlineMs: 120_000,
			turnBudgetMs: 300_000,
			minAttemptMs: 20_000,
		});
		expect(DEFAULT_MISTRAL_SUB_BUDGET.turnBudgetMs).toBeGreaterThanOrEqual(
			2 * DEFAULT_MISTRAL_SUB_BUDGET.attemptDeadlineMs,
		);
	});

	it("streams every update as it arrives, ahead of the final reply, and reports transport activity", async () => {
		const script = scriptFile([
			"@reply",
			"@thought checking the notes",
			"@tool t1 pending Read notes.md",
			"@tool t1 completed -",
			"I read this as a file read: I need its contents.",
			'TOOL_CALL read {"path":"notes.md"}',
		]);
		const fake = fakeVibeAcp("scripted", script);
		stubLane(fake);
		const activities: number[] = [];
		const stream = streamMistralSub(fakeModel(), userContext("read notes.md"), {
			onTransportActivity: () => activities.push(activities.length + 1),
		});
		const thinkingBeforeDone: string[] = [];
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) {
			events.push(event);
			if (event.type === "thinking_delta") thinkingBeforeDone.push(event.delta);
		}
		expect(events.at(-1)?.type).toBe("done");
		expect(thinkingBeforeDone.join("")).toBe(
			'[vibe thinking] checking the notes\n[vibe tool] Read notes.md (pending)\n[vibe tool] Read notes.md (completed)\n\n[vibe reply] I read this as a file read: I need its contents.\nTOOL_CALL read {"path":"notes.md"}\n',
		);
		expect(activities.length).toBe(7);
		expect(events.filter((event) => event.type === "thinking_start")).toHaveLength(1);
		expect(events.filter((event) => event.type === "thinking_end")).toHaveLength(1);
		expect(events.filter((event) => event.type === "thinking_delta")).toHaveLength(7);
	});

	it("spawns nothing for an already-aborted turn and reports it as aborted", async () => {
		const fake = fakeVibeAcp("happy");
		stubLane(fake);
		const controller = new AbortController();
		controller.abort();
		const { events, message } = await collect(
			streamMistralSub(fakeModel(), userContext("go"), { signal: controller.signal }),
		);
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.stopReason).toBe("aborted");
		expect(spawnCount(fake.spawnLog)).toBe(0);
	});

	it("runs the registered lane through the model runtime end to end", async () => {
		const fake = fakeVibeAcp("config");
		stubLane(fake);
		const { providerId, config } = capturedRegistration();
		const runtime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		await runtime.registerProvider(providerId, config);
		await runtime.refresh({ allowNetwork: false });
		const model = runtime
			.getAvailableSnapshot()
			.find((entry) => entry.provider === MISTRAL_SUB_PROVIDER_ID && entry.id === MODEL_ID);
		if (model === undefined) throw new Error("mistral-sub model not available after refresh");
		const message = await runtime.streamSimple(model, userContext("go")).result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{
				type: "thinking",
				thinking: "[vibe reply] CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n",
			},
			{ type: "text", text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-" },
		]);
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});
});
