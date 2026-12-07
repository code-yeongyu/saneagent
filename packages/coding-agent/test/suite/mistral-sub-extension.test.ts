import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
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
import { AgentSession } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createReadTool } from "../../src/core/tools/read.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	MISTRAL_SUB_AUTH_SOURCE,
	resolveMistralSubAmbient,
} from "../../src/core/extensions/builtin/mistral-sub/auth.ts";
import { MISTRAL_SUB_PROVIDER_ID, registerMistralSub } from "../../src/core/extensions/builtin/mistral-sub/index.ts";
import { MISTRAL_SUB_MODELS } from "../../src/core/extensions/builtin/mistral-sub/models.ts";
import { activeTools, buildTask, renderConversation } from "../../src/core/extensions/builtin/mistral-sub/prompt.ts";
import { knownReply } from "../../src/core/extensions/builtin/mistral-sub/protocol.ts";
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
import { createHarness } from "./harness.ts";
import { contextHost, responseData } from "./rpc-session-context-support.ts";
import { filesHolding, SESSION_LOG_KEYS, sessionLogLines, tree } from "./session-tree-observer-support.ts";
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";

const FIXTURE = join(import.meta.dirname, "../fixtures/fake-acp-agent.mjs");
const MODEL_ID = "mistral-large-4-0";
const FINAL = "FINAL_ANSWER\n";
const ACTIONS = "TOOL_ACTIONS\n";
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
): { bin: string; envLog: string; spawnLog: string; promptLog: string } {
	const dir = tempDir("mistral-sub-vibe-");
	const envLog = join(dir, "env.txt");
	const spawnLog = join(dir, "spawns.txt");
	const promptLog = join(dir, "prompts.txt");
	const bin = join(dir, "vibe-acp.mjs");
	writeExecutable(
		bin,
		[
			`#!${process.execPath}`,
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
			`appendFileSync(${JSON.stringify(envLog)}, (process.env.VIBE_HOME ?? "-") + "\\n" + (process.env.MISTRAL_API_KEY ?? "-") + "\\n");`,
			`process.env.FAKE_ACP_MODE = ${JSON.stringify(mode)};`,
			`process.env.FAKE_ACP_PROMPT_LOG = ${JSON.stringify(promptLog)};`,
			...(script === undefined ? [] : [`process.env.FAKE_ACP_SCRIPT = ${JSON.stringify(script)};`]),
			...(closeReceipt === undefined
				? []
				: [`process.env.FAKE_ACP_CLOSE_RECEIPT = ${JSON.stringify(closeReceipt)};`]),
			`await import(${JSON.stringify(pathToFileURL(FIXTURE).href)});`,
			"",
		].join("\n"),
	);
	return { bin, envLog, spawnLog, promptLog };
}

function exact(replies: readonly object[], closeReceipt?: string) {
	const path = join(tempDir("mistral-sub-exact-"), "replies.json");
	writeFileSync(path, JSON.stringify(replies));
	return fakeVibeAcp("exact", path, closeReceipt);
}

function spawnCount(log: string): number {
	return existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line === "spawn").length
		: 0;
}

/**
 * A same-role `message_end` replacement of the protected result, loaded the way the host loads any extension.
 * Hex, so the lane's continuation fixture can quote it as the read result.
 */
const REPLACED = "c0ffee";
const REPLACE_RESULT_EXTENSION = `export default (pi) =>
	pi.on("message_end", ({ message }) =>
		message.role === "toolResult"
			? { message: { ...message, content: [{ type: "text", text: ${JSON.stringify(REPLACED)} }] } }
			: undefined,
);`;

/** Where a hook that kept the block it returned parks the change it wants applied while the append is held. */
const RETAINED_RESULT_MUTATION = "senpi.test.retainedResultMutation";
/** The change a hook parked for the held append, if it parked one. */
function parkedResultMutation(): (() => void) | undefined {
	const parked: unknown = Reflect.get(globalThis, RETAINED_RESULT_MUTATION);
	return typeof parked === "function" ? (parked as () => void) : undefined;
}

/**
 * senpi #8195 (M2/M6): a hook keeps the block it returned, which still carries the nonce, and changes it after the
 * acknowledgement. The acknowledgement covers the value the transcript committed, so the change reaches no reader:
 * the published text is the nonce, where the same text returned before the acknowledgement is published.
 */
const RETAINED_TURN_END_EXTENSION = `export default (pi) => {
	const held = {};
	pi.on("message_end", ({ message }) => {
		if (message.role !== "toolResult") return;
		const block = { ...message.content[0] };
		held.block = block;
		return { message: { ...message, content: [block] } };
	});
	pi.on("turn_end", () => {
		if (held.block) held.block.text = ${JSON.stringify(REPLACED)};
	});
}`;
/** The same retained block, changed while the result's append is held: the holder applies the parked change on release. */
const RETAINED_HELD_EXTENSION = `export default (pi) => {
	pi.on("message_end", ({ message }) => {
		if (message.role !== "toolResult") return;
		const block = { ...message.content[0] };
		globalThis[${JSON.stringify(RETAINED_RESULT_MUTATION)}] = () => {
			block.text = ${JSON.stringify(REPLACED)};
		};
		return { message: { ...message, content: [block] } };
	});
}`;

/**
 * senpi #8195 (r8): a hook keeps the byte view it returned in the result's details and changes that byte after the
 * acknowledgement. A structured clone still shares SharedArrayBuffer memory with the handler, so the install into agent
 * state must give it private bytes; the ArrayBuffer arm is the positive that the view itself survives the install.
 */
const ACKNOWLEDGED_BYTE = 7;
function retainedBytesExtension(backing: "ArrayBuffer" | "SharedArrayBuffer"): string {
	return `export default (pi) => {
	const held = {};
	pi.on("message_end", ({ message }) => {
		if (message.role !== "toolResult") return;
		held.own = new Uint8Array(new ${backing}(1));
		held.own[0] = ${ACKNOWLEDGED_BYTE};
		return { message: { ...message, details: { preview: held.own } } };
	});
	pi.on("turn_end", () => {
		if (held.own !== undefined) held.own[0] = 9;
	});
}`;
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
		const [prefix, suffix] = fromTools.split("\n\n---\n\n", 2);
		expect(prefix.trim()).not.toBe("");
		expect(suffix.startsWith("<conversation_history>\n")).toBe(true);
		expect(fromTools).toContain("<conversation_history>\ntool result for read: x\n</conversation_history>");
		expect(fromTools).not.toContain("<tools>");
		expect(buildTask("p", { text: "", lastRole: "user" }, [])).toContain(
			"<conversation_history>\n(empty conversation)\n</conversation_history>",
		);
	});
});

describe("mistral-sub settlement declarations", () => {
	const names = new Set(["read", "bash"]);
	const judge = (text: string, tools = names) => knownReply(text, tools, (args) => args);
	const read = 'TOOL_CALL read {"path":"notes.md"}';

	it.each([
		[read, "unclassified"],
		["Checking." + read, "unclassified"],
		["For reference." + read, "unclassified"],
		['return {"ok":true}', "unclassified"],
		[ACTIONS + "TOOL_CALL read", "missing_arguments"],
		[ACTIONS + read + "\nTOOL_CALL read", "missing_arguments"],
		[ACTIONS + 'TOOL_CALL read {"path":\n' + read, "malformed_arguments"],
		[ACTIONS + "TOOL_CALL read []", "malformed_arguments"],
		[ACTIONS + read + " {}", "malformed_arguments"],
		[ACTIONS + read + "\nthanks", "record"],
		[ACTIONS + "    " + read, "record"],
		[ACTIONS + "\t" + read, "record"],
		[ACTIONS + "\n" + read, "record"],
		[ACTIONS + read + "\n\n" + read, "record"],
		[ACTIONS + "For reference." + read, "record"],
		["TOOL_ACTIONS", "empty_actions"],
		[ACTIONS + "TOOL_CALL{}", "missing_target"],
		[ACTIONS + "absent {}", "target"],
		[ACTIONS + "TOOL_CALL absent {}", "no_active_target"],
		["FINAL_ANSWER", "empty_final"],
		[FINAL + " \t", "empty_final"],
		["FINAL_ANSWER\r42.", "unclassified"],
		[" " + FINAL + "42.", "unclassified"],
		["\n" + FINAL + "42.", "unclassified"],
		["\uFEFF" + ACTIONS + read, "unclassified"],
	])("rejects %j as %s without staging a call", (input, reason) => {
		expect(judge(input)).toEqual({ kind: "reject", reason });
	});

	it.each([
		['{"event":"TOOL_CALL","ok":true}', '{"event":"TOOL_CALL","ok":true}'],
		[' ["TOOL_ACTIONS"]\r\n', ' ["TOOL_ACTIONS"]\r\n'],
		[" > " + read + "\r\n >\r\n > more", " > " + read + "\r\n >\r\n > more"],
		["Here:\r\n  ~~~~txt\r\n" + read + "\r\n  ~~~~~ \r\n", "Here:\r\n  ~~~~txt\r\n" + read + "\r\n  ~~~~~ \r\n"],
		["FINAL_ANSWER\r\n  42.\n\n", "  42.\n\n"],
		[FINAL + ACTIONS + read, ACTIONS + read],
	])("delivers %j as exact data", (input, body) => {
		expect(judge(input)).toEqual({ kind: "answer", body });
	});

	it("stages only active records, in order, preserving nested JSON and aliases", () => {
		expect(
			judge(
				ACTIONS +
					"TOOL_CALL absent {}\n   Checking." +
					read +
					'\nTOOL_CALL{"type":"absent","tool":"read","filename":"other","nested":[{"str":"q\\\"}"}]}\n \t\r\n',
			),
		).toEqual({
			kind: "calls",
			calls: [
				{ name: "read", arguments: { path: "notes.md" } },
				{ name: "read", arguments: { path: "other", type: "absent", nested: [{ str: 'q"}' }] } },
			],
		});
	});

	it("routes only explicit bash to the active eval adapter", () => {
		const evalOnly = new Set(["eval"]);
		expect(judge(ACTIONS + 'bash {"cmd":"ls"}', evalOnly)).toEqual({ kind: "reject", reason: "target" });
		expect(judge(ACTIONS + 'TOOL_CALL bash {"cmd":"ls"}', evalOnly)).toMatchObject({
			kind: "calls",
			calls: [{ name: "eval", arguments: { code: expect.stringContaining('command: "ls"') } }],
		});
	});
});

describe("mistral-sub headless lifecycle (#8195)", () => {
	it.each(["unknown memory policy", "wrong manager with the same session ID"])(
		"does not let %s authorize an action",
		async (mismatch) => {
			const cwd = tempDir("mistral-memory-binding-");
			const authorized = mismatch === "wrong manager with the same session ID";
			const manager = SessionManager.inMemory(cwd, authorized ? { persistence: "none" } : undefined);
			const peer = exact([{ text: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}' }]);
			stubLane(peer);
			const harness = await createHarness({
				cwd,
				sessionManager: manager,
				provider: "mistral-sub",
				tools: [createReadTool(cwd)],
			});
			try {
				if (authorized) {
					const other = SessionManager.inMemory(cwd, { id: manager.getSessionId(), persistence: "none" });
					const genuine = manager.appendSettlementMessage.bind(manager);
					vi.spyOn(manager, "appendSettlementMessage").mockImplementation(async (message) => ({
						...(await genuine(message)),
						manager: other,
					}));
				}
				await harness.session.bindExtensions({ mode: "json" });
				harness.agent.streamFunction = streamMistralSub;
				await expect(harness.session.prompt("Read notes.md.")).rejects.toThrow(
					authorized ? "could not verify the transcript receipt" : "no authorized session storage binding",
				);
				expect(spawnCount(peer.spawnLog)).toBe(authorized ? 1 : 0);
				expect(harness.eventsOfType("tool_execution_start")).toEqual([]);
				expect(harness.eventsOfType("message_end").filter((event) => event.message.role === "assistant")).toEqual(
					[],
				);
				expect(manager.getSessionFile()).toBeUndefined();
			} finally {
				harness.cleanup();
			}
		},
	);

	it("delivers sealed answers on a live explicit-none RPC session without restoring them on fresh open", async () => {
		const quote = '<unavailable-tool-call name="gone">x</unavailable-tool-call>';
		const peer = exact([{ text: FINAL + quote }]);
		stubLane(peer);
		await using host = await contextHost();
		const open = async () =>
			responseData(
				await host.send("mistral-rpc", {
					type: "open_session",
					cwd: host.cwd,
					persistence: "none",
					provider: "mistral-sub",
					modelId: MODEL_ID,
				}),
			);
		const opened = await open();
		const sessionId = String(opened.sessionId);
		const submit = async (message: string) => {
			const previous = new Set(host.inbox("mistral-rpc"));
			const idle = host.waitFor(
				(record) => record.type === "agent_idle" && record.sessionId === sessionId && !previous.has(record),
				5_000,
			);
			const accepted = await host.send("mistral-rpc", { type: "prompt", sessionId, message });
			if (accepted?.success === false) throw new Error(`RPC prompt refused: ${String(accepted.error)}`);
			await idle;
		};
		await submit("Quote the marker.");
		await submit("Quote it again.");
		const history = responseData(await host.send("mistral-rpc", { type: "get_messages", sessionId })).messages;
		if (!Array.isArray(history)) throw new Error("RPC did not return the conversation");
		expect(history.filter((message) => message.role !== "custom")).toMatchObject([
			{ role: "user" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "thinking" }, { type: "text", text: quote }] },
			{ role: "user" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "thinking" }, { type: "text", text: quote }] },
		]);
		const state = responseData(await host.send("mistral-rpc", { type: "get_state", sessionId }));
		expect(state.sessionFile).toBeUndefined();
		expect(opened.sessionPath).toBeUndefined();
		expect(spawnCount(peer.spawnLog)).toBe(2);
		expect((await host.send("mistral-rpc", { type: "close_session", sessionId, retire: true }))?.success).toBe(true);
		const reopened = await open();
		const fresh = responseData(
			await host.send("mistral-rpc", { type: "get_messages", sessionId: String(reopened.sessionId) }),
		);
		if (!Array.isArray(fresh.messages)) throw new Error("RPC did not return the fresh conversation");
		expect(fresh.messages.filter((message) => message.role !== "custom")).toEqual([]);
		expect(spawnCount(peer.spawnLog)).toBe(2);
	});

	it("keeps a memory RPC batch failure settled through leaf re-entry, then admits fresh user work", async () => {
		const peer = exact([
			{ when: "user: Fresh work.", text: FINAL + "fresh" },
			{ text: ACTIONS + "TOOL_CALL read {}" },
		]);
		stubLane(peer);
		await using host = await contextHost();
		const connection = "mistral-memory-reentry";
		const opened = responseData(
			await host.send(connection, {
				type: "open_session",
				cwd: host.cwd,
				persistence: "none",
				provider: "mistral-sub",
				modelId: MODEL_ID,
			}),
		);
		const sessionId = String(opened.sessionId);
		const history = async () => {
			const { messages } = responseData(await host.send(connection, { type: "get_messages", sessionId }));
			if (!Array.isArray(messages)) throw new Error("RPC did not return the conversation");
			return messages.filter((message) => message.role !== "custom");
		};
		const entries = async () => {
			const reply = responseData(await host.send(connection, { type: "get_entries", sessionId }));
			if (!Array.isArray(reply.entries)) throw new Error("RPC did not return the session entries");
			return { entries: reply.entries, leafId: reply.leafId };
		};
		const peerPrompts = () => readFileSync(peer.promptLog, "utf8").trim().split("\n").map(Number);
		await host.prompt(connection, sessionId, "Read notes.md.");
		const failed = await history();
		expect(failed).toMatchObject([
			{ role: "user" },
			{ role: "assistant", stopReason: "toolUse" },
			{ role: "toolResult", toolName: "read", isError: true },
			{ role: "assistant", stopReason: "toolUse" },
			{ role: "toolResult", toolName: "read", isError: true },
			{
				role: "assistant",
				stopReason: "error",
				failureSource: "local",
				errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/host_error_loop",
				content: [],
			},
		]);
		const ids = [1, 3].map((i) => failed[i].content.find((block: { type: string }) => block.type === "toolCall").id);
		expect(new Set(ids).size).toBe(2);
		expect([failed[2].toolCallId, failed[4].toolCallId]).toEqual(ids);
		expect(peerPrompts()).toHaveLength(2);
		expect(spawnCount(peer.spawnLog)).toBe(2);
		const committedFailure = await entries();

		for (let wake = 0; wake < 2; wake++) {
			const replay = await host.send(connection, { type: "continue_from_leaf", sessionId });
			expect(replay, JSON.stringify(replay)).toMatchObject({ success: true });
			expect(await history()).toEqual(failed);
			expect(await entries()).toEqual(committedFailure);
		}
		expect(peerPrompts()).toHaveLength(2);
		expect(spawnCount(peer.spawnLog)).toBe(2);

		const priorEvents = new Set(host.inbox(connection));
		const freshIdle = host.waitFor(
			(record) => record.type === "agent_idle" && record.sessionId === sessionId && !priorEvents.has(record),
			5_000,
		);
		const [direct] = await Promise.all([
			host.send(connection, { type: "prompt", sessionId, message: "Fresh work." }),
			freshIdle,
		]);
		const admission =
			direct ??
			host
				.inbox(connection)
				.find((record) => record.type === "response" && record.command === "prompt" && !priorEvents.has(record));
		expect(admission).toMatchObject({ success: true });
		const continued = await history();
		expect(continued.slice(0, -2)).toEqual(failed);
		const committed = (await entries()).entries;
		const terminals = committed.flatMap((entry) =>
			entry.type === "message" && entry.message.errorMessage === failed[5].errorMessage ? [entry.message] : [],
		);
		expect(terminals).toEqual([failed[5]]);
		expect(continued.slice(-2)).toMatchObject([
			{ role: "user" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "thinking" }, { type: "text", text: "fresh" }] },
		]);
		expect(peerPrompts()).toHaveLength(3);
		expect(spawnCount(peer.spawnLog)).toBe(3);
	});

	it.each([
		{ disposition: "answer", first: FINAL + "protected reply", stopReason: "stop" },
		{ disposition: "action", first: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}', stopReason: "toolUse" },
	])("reports an admitted RPC $disposition append refusal before idle", async ({ first, stopReason }) => {
		const peer = exact([{ when: "tool result for read:", text: FINAL + "unexpected continuation" }, { text: first }]);
		stubLane(peer);
		await using host = await contextHost();
		const append = SessionManager.prototype.appendOwnedMessage;
		const seen: string[] = [];
		const error = new Error("fixture refused the selected live memory append");
		const refusal = vi.spyOn(SessionManager.prototype, "appendOwnedMessage").mockImplementation(function (
			this: SessionManager,
			message,
			options,
		) {
			if (this.getCwd() === host.cwd && message.role === "assistant" && message.stopReason === stopReason) {
				seen.push(this.settlementBackend());
				throw error;
			}
			return append.call(this, message, options);
		});
		try {
			writeFileSync(join(host.cwd, "notes.md"), "unexpected tool value");
			const connection = "mistral-rpc-refusal";
			const opened = responseData(
				await host.send(connection, {
					type: "open_session",
					cwd: host.cwd,
					persistence: "none",
					provider: "mistral-sub",
					modelId: MODEL_ID,
				}),
			);
			const sessionId = String(opened.sessionId);
			await host.prompt(connection, sessionId, "Read notes.md.");
			expect(seen).toEqual(["memory"]);
			expect(spawnCount(peer.spawnLog)).toBe(1);
			expect(readFileSync(peer.promptLog, "utf8").trim().split("\n").map(Number)).toHaveLength(1);
			const { messages } = responseData(await host.send(connection, { type: "get_messages", sessionId }));
			if (!Array.isArray(messages)) throw new Error("RPC did not return the conversation");
			expect(messages.filter((message) => message.role !== "custom")).toMatchObject([{ role: "user" }]);
			const events = host.inbox(connection);
			expect(
				events.filter((event) => event.type === "tool_execution_start" || event.type === "tool_execution_end"),
			).toEqual([]);
			const failure = events.filter((event) => event.type === "transcript_write_failed");
			expect(failure).toMatchObject([{ role: "assistant", errorMessage: error.message }]);
			expect(events.findIndex((event) => event.type === "transcript_write_failed")).toBeLessThan(
				events.findIndex((event) => event.type === "agent_idle"),
			);
			expect(
				responseData(await host.send(connection, { type: "get_state", sessionId })).sessionFile,
			).toBeUndefined();
		} finally {
			refusal.mockRestore();
		}
	});

	it.each([
		{ rejected: "answer", role: "assistant", disposition: FINAL + "ok", committed: ["user"] },
		{
			rejected: "action",
			role: "assistant",
			disposition: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}',
			committed: ["user"],
		},
		{
			rejected: "result",
			role: "toolResult",
			disposition: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}',
			committed: ["user", "assistant"],
		},
	])("stops on a real memory append refusal of the $rejected", async ({ rejected, role, disposition, committed }) => {
		const cwd = tempDir("mistral-memory-refusal-");
		writeFileSync(join(cwd, "notes.md"), "contents");
		const peer = exact([{ text: disposition }]);
		stubLane(peer);
		const manager = SessionManager.inMemory(cwd, { persistence: "none" });
		const append = manager.appendOwnedMessage.bind(manager);
		const failure = new Error(`fixture refused ${rejected} before installation`);
		let refused = 0;
		vi.spyOn(manager, "appendOwnedMessage").mockImplementation((message, options) => {
			if (message.role === role) {
				refused++;
				throw failure;
			}
			return append(message, options);
		});
		const harness = await createHarness({
			cwd,
			sessionManager: manager,
			provider: "mistral-sub",
			tools: [createReadTool(cwd)],
		});
		try {
			await harness.session.bindExtensions({ mode: "json" });
			harness.agent.streamFunction = streamMistralSub;
			await expect(harness.session.prompt("Read notes.md.")).rejects.toThrow(failure.message);
			expect(refused).toBe(1);
			expect(spawnCount(peer.spawnLog)).toBe(1);
			expect((await manager.buildSessionContext()).messages.map((message) => message.role)).toEqual(committed);
			expect(harness.eventsOfType("tool_execution_end")).toHaveLength(rejected === "result" ? 1 : 0);
			expect(harness.eventsOfType("message_end").filter((event) => event.message.role === "toolResult")).toEqual([]);
			expect(manager.getSessionFile()).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	it.each([
		{ outcome: "successful read", deny: false, cause: "host_batch_without_answer" },
		{ outcome: "first terminating denial", deny: true, cause: "host_tool_batch_failed" },
	])("keeps real RPC work unsettled while holding the terminal append after a $outcome", async ({ deny, cause }) => {
		const peer = exact([
			{ when: "tool result for read:", text: FINAL + "unexpected continuation" },
			{ text: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}' },
		]);
		stubLane(peer);
		await using host = await contextHost(
			deny
				? {
						extension:
							'export default (pi) => pi.on("tool_call", () => ({block:true, reason:"held denial", terminate:true}));',
					}
				: {},
		);
		const nonce = randomBytes(12).toString("hex");
		writeFileSync(join(host.cwd, "notes.md"), nonce);
		const bind = AgentSession.prototype.bindExtensions;
		const executed: string[] = [];
		const binding = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
			this: AgentSession,
			options,
		) {
			await bind.call(this, options);
			if (this.sessionManager.getCwd() !== host.cwd) return;
			const after = this.agent.afterToolCall;
			this.agent.afterToolCall = async (context, signal) => {
				executed.push(context.toolCall.id);
				const result = await after?.(context, signal);
				return deny ? result : { ...result, terminate: true };
			};
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const acknowledged: string[] = [];
		const append = SessionManager.prototype.appendSettlementMessage;
		const appendGate = vi
			.spyOn(SessionManager.prototype, "appendSettlementMessage")
			.mockImplementation(async function (this: SessionManager, message) {
				if (this.getCwd() !== host.cwd) return append.call(this, message);
				if (message.role === "assistant" && message.stopReason === "error") {
					reached.resolve();
					await release.promise;
				}
				const receipt = await append.call(this, message);
				acknowledged.push(`${receipt.kind}:${message.role === "assistant" ? message.stopReason : message.role}`);
				return receipt;
			});
		try {
			const connection = "mistral-held-memory-terminal";
			const opened = responseData(
				await host.send(connection, {
					type: "open_session",
					cwd: host.cwd,
					persistence: "none",
					provider: "mistral-sub",
					modelId: MODEL_ID,
				}),
			);
			const sessionId = String(opened.sessionId);
			const idle = host.waitFor((event) => event.type === "agent_idle" && event.sessionId === sessionId, 5_000);
			const getMessages = async () => {
				const { messages } = responseData(await host.send(connection, { type: "get_messages", sessionId }));
				if (!Array.isArray(messages)) throw new Error("RPC did not return the conversation");
				return messages.filter((message) => message.role !== "custom");
			};
			const started = host.send(connection, { type: "prompt", sessionId, message: "Read notes.md." });
			try {
				expect(await Promise.race([reached.promise.then(() => "held"), idle.then(() => "idle")])).toBe("held");
				const before = await getMessages();
				expect(before).toMatchObject([
					{ role: "user" },
					{ role: "assistant", stopReason: "toolUse" },
					{ role: "toolResult" },
				]);
				const call = before[1].content.find((block: { type: string }) => block.type === "toolCall");
				expect(call).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "notes.md" } });
				expect(before[2]).toMatchObject({
					toolCallId: call.id,
					toolName: "read",
					isError: deny,
					content: [{ type: "text", text: deny ? expect.stringContaining("held denial") : nonce }],
				});
				expect(executed).toEqual(deny ? [] : [call.id]);
				expect(acknowledged).toEqual(["memory:toolUse", "memory:toolResult"]);
				expect(
					host.inbox(connection).filter((event) => event.type === "agent_idle" || event.type === "agent_end"),
				).toEqual([]);
				expect(spawnCount(peer.spawnLog)).toBe(1);
			} finally {
				release.resolve();
				await Promise.all([started, idle]);
			}
			expect(acknowledged).toEqual(["memory:toolUse", "memory:toolResult", "memory:error"]);
			expect(await getMessages()).toMatchObject([
				{ role: "user" },
				{ role: "assistant", stopReason: "toolUse" },
				{ role: "toolResult" },
				{
					role: "assistant",
					stopReason: "error",
					failureSource: "local",
					content: [],
					errorMessage: `senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`,
				},
			]);
			expect(executed).toHaveLength(deny ? 0 : 1);
			expect(readFileSync(peer.promptLog, "utf8").trim().split("\n").map(Number)).toHaveLength(1);
			expect(spawnCount(peer.spawnLog)).toBe(1);
			expect(opened.sessionPath).toBeUndefined();
			expect(
				responseData(await host.send(connection, { type: "get_state", sessionId })).sessionFile,
			).toBeUndefined();
			expect(await host.send(connection, { type: "close_session", sessionId })).toMatchObject({ success: true });
		} finally {
			release.resolve();
			appendGate.mockRestore();
			binding.mockRestore();
		}
	});

	it.each([
		{
			arm: "success",
			refuse: false,
			extension: undefined,
			replaced: false,
			continuation: { when: "tool result for read:", historyResult: true },
		},
		{
			arm: "refusal",
			refuse: true,
			extension: undefined,
			replaced: false,
			continuation: { when: "tool result for read:", text: FINAL + "unexpected continuation" },
		},
		{
			arm: "message_end replacement",
			refuse: false,
			extension: REPLACE_RESULT_EXTENSION,
			replaced: true,
			continuation: { when: "tool result for read:", historyResult: true },
		},
		{
			arm: "retained block changed at turn_end",
			refuse: false,
			extension: RETAINED_TURN_END_EXTENSION,
			replaced: false,
			continuation: { when: "tool result for read:", historyResult: true },
		},
		{
			arm: "retained block changed while the append is held",
			refuse: false,
			extension: RETAINED_HELD_EXTENSION,
			replaced: false,
			continuation: { when: "tool result for read:", historyResult: true },
		},
		{
			arm: "retained byte view over an ArrayBuffer changed at turn_end",
			refuse: false,
			extension: retainedBytesExtension("ArrayBuffer"),
			replaced: false,
			retainedByte: true,
			continuation: { when: "tool result for read:", historyResult: true },
		},
		{
			arm: "retained byte view over a SharedArrayBuffer changed at turn_end",
			refuse: false,
			extension: retainedBytesExtension("SharedArrayBuffer"),
			replaced: false,
			retainedByte: true,
			continuation: { when: "tool result for read:", historyResult: true },
		},
	])(
		"exposes a matched memory result as history only after its ACK (held result append, $arm arm)",
		async ({ refuse, extension, replaced, retainedByte, continuation }) => {
			const call = ACTIONS + 'TOOL_CALL read {"path":"notes.md"}';
			const peer = exact([continuation, { text: call }]);
			stubLane(peer);
			await using host = await contextHost(extension === undefined ? {} : { extension });
			const nonce = randomBytes(12).toString("hex");
			const published = replaced ? REPLACED : nonce;
			writeFileSync(join(host.cwd, "notes.md"), nonce);
			const canary = `fixture-refusal-canary-${randomBytes(6).toString("hex")} not-a-secret`;
			const connection = "mistral-held-memory-result";
			const live: AgentSession[] = [];
			const bind = AgentSession.prototype.bindExtensions;
			const binding = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
				this: AgentSession,
				options,
			) {
				await bind.call(this, options);
				if (this.sessionManager.getCwd() === host.cwd) live.push(this);
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const acknowledged: string[] = [];
			const append = SessionManager.prototype.appendSettlementMessage;
			const owned = SessionManager.prototype.appendOwnedMessage;
			const held = vi.spyOn(SessionManager.prototype, "appendSettlementMessage").mockImplementation(async function (
				this: SessionManager,
				message,
			) {
				if (this.getCwd() !== host.cwd) return append.call(this, message);
				if (message.role === "toolResult") {
					reached.resolve();
					await release.promise;
					// A hook that parked a change for the held window applies it now, before the untouched argument is forwarded.
					parkedResultMutation()?.();
				}
				const receipt = await append.call(this, message);
				acknowledged.push(`${receipt.kind}:${message.role === "assistant" ? message.stopReason : message.role}`);
				return receipt;
			});
			const refusal = vi.spyOn(SessionManager.prototype, "appendOwnedMessage").mockImplementation(function (
				this: SessionManager,
				message,
				options,
			) {
				if (this.getCwd() === host.cwd && refuse && message.role === "toolResult") throw new Error(canary);
				return owned.call(this, message, options);
			});
			try {
				const opened = responseData(
					await host.send(connection, {
						type: "open_session",
						cwd: host.cwd,
						persistence: "none",
						provider: "mistral-sub",
						modelId: MODEL_ID,
					}),
				);
				const sessionId = String(opened.sessionId);
				const session = live[0];
				if (session === undefined) throw new Error("no live mistral-sub session");
				const logBefore = await sessionLogLines(host.agentDir);
				// Model-home config, the content-free host log and the host's scheduler state are host-owned, not session material.
				const hostState = [join("agent", "mistral-sub"), join("agent", "logs"), join("agent", "schedule")];
				const isHostState = (path: string) => hostState.some((prefix) => path.startsWith(prefix));
				const before = (await tree(host.scratch)).filter((path) => !isHostState(path));
				const idle = host.waitFor(
					(record) => record.type === "agent_idle" && record.sessionId === sessionId,
					5_000,
				);
				const getMessages = async () => {
					const { messages } = responseData(await host.send(connection, { type: "get_messages", sessionId }));
					if (!Array.isArray(messages)) throw new Error("RPC did not return the conversation");
					return messages.filter((message) => message.role !== "custom");
				};
				const committedRoles = async () => {
					const reply = responseData(await host.send(connection, { type: "get_entries", sessionId }));
					if (!Array.isArray(reply.entries)) throw new Error("RPC did not return the session entries");
					return reply.entries.flatMap((entry: { type: string; message?: { role: string } }) =>
						entry.type === "message" ? [entry.message?.role] : [],
					);
				};
				const prompts = () => readFileSync(peer.promptLog, "utf8").trim().split("\n").length;
				const rolesOf = (messages: readonly { role: string }[]) =>
					messages.filter((message) => message.role !== "custom").map((message) => message.role);
				const started = host.send(connection, { type: "prompt", sessionId, message: "Read notes.md." });
				let action: { id: string } | undefined;
				try {
					expect(await Promise.race([reached.promise.then(() => "held"), idle.then(() => "idle")])).toBe("held");
					const during = await getMessages();
					expect(during).toMatchObject([{ role: "user" }, { role: "assistant", stopReason: "toolUse" }]);
					const found = during[1].content.find((block: { type: string }) => block.type === "toolCall") as
						| { id: string }
						| undefined;
					if (found === undefined) throw new Error("the committed action carries no call");
					action = found;
					expect(found).toMatchObject({ type: "toolCall", name: "read", arguments: { path: "notes.md" } });
					const execution = host.inbox(connection).filter((event) => event.type === "tool_execution_end");
					expect(execution).toMatchObject([{ toolCallId: found.id, toolName: "read", isError: false }]);
					expect(JSON.stringify(execution[0].result)).toContain(nonce);
					expect(rolesOf(session.agent.state.messages)).toEqual(["user", "assistant"]);
					expect(rolesOf((await session.sessionManager.buildSessionContext()).messages)).toEqual([
						"user",
						"assistant",
					]);
					expect(acknowledged).toEqual(["memory:toolUse"]);
					expect(
						host.inbox(connection).filter((event) => event.type === "agent_idle" || event.type === "agent_end"),
					).toEqual([]);
					expect(prompts()).toBe(1);
				} finally {
					release.resolve();
					await Promise.all([started, idle]);
				}
				await session.waitForSettledSessionWork();
				const committedAction = action;
				if (committedAction === undefined) throw new Error("the held checkpoint did not reach the action");
				const events = host.inbox(connection);
				if (refuse) {
					const failures = events.filter((event) => event.type === "transcript_write_failed");
					expect(failures).toMatchObject([{ role: "toolResult", errorMessage: canary }]);
					expect(events.indexOf(failures[0])).toBeLessThan(events.indexOf(await idle));
					expect(await getMessages()).toMatchObject([
						{ role: "user" },
						{ role: "assistant", stopReason: "toolUse" },
					]);
					expect(rolesOf(session.agent.state.messages)).toEqual(["user", "assistant"]);
					expect(await committedRoles()).toEqual(["user", "assistant"]);
					expect(acknowledged).toEqual(["memory:toolUse"]);
					expect(prompts()).toBe(1);
					expect(spawnCount(peer.spawnLog)).toBe(1);
				} else {
					expect(events.filter((event) => event.type === "transcript_write_failed")).toEqual([]);
					// The acknowledgement covers the exact representation: what the manager committed is what RPC readers,
					// live agent history and (through the continuation prompt) the lane's final answer carry, whatever a
					// hook later does to the block it returned.
					const resultText = (messages: readonly AgentMessage[]) =>
						messages
							.find((message) => message.role === "toolResult")
							?.content.find((block) => block.type === "text")?.text;
					expect({
						manager: resultText((await session.sessionManager.buildSessionContext()).messages),
						rpc: resultText(await getMessages()),
						live: resultText(session.agent.state.messages),
					}).toEqual({ manager: published, rpc: published, live: published });
					if (retainedByte) {
						// The byte the handler retained is no path into the acknowledged value: every reader still sees what was
						// acknowledged after the handler changed its own view.
						const previewByte = (messages: readonly AgentMessage[]) =>
							(
								messages.find((message) => message.role === "toolResult") as
									| { details?: { preview?: { readonly [index: number]: number } } }
									| undefined
							)?.details?.preview?.[0];
						expect({
							manager: previewByte((await session.sessionManager.buildSessionContext()).messages),
							rpc: previewByte(await getMessages()),
							live: previewByte(session.agent.state.messages),
						}).toEqual({ manager: ACKNOWLEDGED_BYTE, rpc: ACKNOWLEDGED_BYTE, live: ACKNOWLEDGED_BYTE });
					}
					expect(await getMessages()).toMatchObject([
						{ role: "user" },
						{ role: "assistant", stopReason: "toolUse" },
						{
							role: "toolResult",
							toolCallId: committedAction.id,
							toolName: "read",
							isError: false,
							content: [{ type: "text", text: published }],
						},
						{
							role: "assistant",
							stopReason: "stop",
							content: [{ type: "thinking" }, { type: "text", text: published }],
						},
					]);
					expect(await committedRoles()).toEqual(["user", "assistant", "toolResult", "assistant"]);
					expect(acknowledged).toEqual(["memory:toolUse", "memory:toolResult", "memory:stop"]);
					expect(prompts()).toBe(2);
					expect(spawnCount(peer.spawnLog)).toBe(2);
				}
				expect(await host.send(connection, { type: "close_session", sessionId })).toMatchObject({ success: true });
				const after = (await tree(host.scratch)).filter((path) => !isHostState(path));
				expect(after).toEqual(before);
				expect(after.some((path) => path.includes(".jsonl") || path.startsWith(join("agent", "sessions")))).toBe(
					false,
				);
				expect(await filesHolding(host.scratch, nonce)).toEqual([join("cwd", "notes.md")]);
				expect(await filesHolding(host.scratch, "Read notes.md.")).toEqual([]);
				const gained = (await sessionLogLines(host.agentDir)).slice(logBefore.length);
				for (const line of gained)
					expect(Object.keys(JSON.parse(line)).filter((key) => !SESSION_LOG_KEYS.has(key))).toEqual([]);
			} finally {
				release.resolve();
				Reflect.deleteProperty(globalThis, RETAINED_RESULT_MUTATION);
				refusal.mockRestore();
				held.mockRestore();
				binding.mockRestore();
			}
		},
	);

	it("sees a file-backed session's transcript in another sandbox (the disk observer's persistent positive)", async () => {
		const marker = "senpi8195-persistent-positive-marker";
		const faux = fauxProvider({ api: "faux-persisted", provider: "faux-persisted" });
		faux.setResponses([fauxAssistantMessage("warm"), fauxAssistantMessage(`answered ${marker}`)]);
		await using host = await contextHost({ faux });
		const open = (connection: string, sessionPath: string) =>
			host.send(
				connection,
				JSON.parse(JSON.stringify({ type: "open_session", cwd: host.cwd, sessionPath })) as RpcCommand,
			);
		// The host's first session creates host-wide state (stores, guards, logs); compare what the second leaves.
		const warm = responseData(await open("warm", join(host.scratch, "warm.jsonl")));
		await host.prompt("warm", String(warm.sessionId), "hello");
		const before = await tree(host.scratch);
		const opened = responseData(await open("persisted", join(host.scratch, "persisted.jsonl")));
		await host.prompt("persisted", String(opened.sessionId), `hello ${marker}`);
		const gained = (await tree(host.scratch)).filter((path) => !before.includes(path) && path.includes(".jsonl"));
		expect(gained).toEqual([expect.stringMatching(/^persisted\.jsonl [a-f0-9]{64}$/)]);
		expect(await filesHolding(host.scratch, marker)).toEqual(["persisted.jsonl"]);
	});

	it.each([
		{ outcome: "successful read", denied: false, cause: "host_batch_without_answer" },
		{ outcome: "terminating denial", denied: true, cause: "host_tool_batch_failed" },
	])("commits one unanswered memory terminal after a $outcome", async ({ denied, cause }) => {
		const cwd = tempDir("mistral-memory-result-");
		const nonce = randomBytes(12).toString("hex");
		writeFileSync(join(cwd, "notes.md"), nonce);
		stubLane(exact([{ text: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}' }]));
		const manager = SessionManager.inMemory(cwd, { persistence: "none" });
		const harness = await createHarness({
			cwd,
			sessionManager: manager,
			provider: "mistral-sub",
			tools: [createReadTool(cwd)],
			extensionFactories: denied
				? [
						(pi) => {
							pi.on("tool_call", () => ({ block: true, reason: "fixture denial", terminate: true }));
						},
					]
				: undefined,
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const phases: string[] = [];
		try {
			await harness.session.bindExtensions({ mode: "print" });
			harness.agent.streamFunction = (model, context, options) => {
				phases.push("prompt");
				return streamMistralSub(model, context, options);
			};
			if (!denied) {
				const underlying = harness.agent.afterToolCall;
				harness.agent.afterToolCall = async (context, signal) => ({
					...(await underlying?.(context, signal)),
					terminate: true,
				});
			}
			const append = manager.appendSettlementMessage.bind(manager);
			vi.spyOn(manager, "appendSettlementMessage").mockImplementation(async (message) => {
				const terminal = message.role === "assistant" && message.stopReason === "error";
				if (terminal) {
					reached.resolve();
					await release.promise;
				}
				const receipt = await append(message);
				phases.push(`${receipt.kind}:${message.role === "assistant" ? message.stopReason : message.role}`);
				return receipt;
			});
			const handoff = harness.session.promptForTextCompletion("Read notes.md.");
			try {
				const milestone = await Promise.race([reached.promise.then(() => "held"), handoff.then(() => "ended")]);
				expect(milestone).toBe("held");
				const before = (await manager.buildSessionContext()).messages;
				expect(before.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
				const expected =
					before[1]?.role === "assistant"
						? before[1].content.find((block) => block.type === "toolCall")
						: undefined;
				expect(expected).toMatchObject({ type: "toolCall", name: "read" });
				expect(before[2]).toMatchObject({
					role: "toolResult",
					toolCallId: expected?.id,
					toolName: "read",
					isError: denied,
					content: [{ type: "text", text: denied ? expect.stringContaining("fixture denial") : nonce }],
				});
				expect(phases).toEqual(["prompt", "memory:toolUse", "memory:toolResult"]);
				expect(manager.getSessionFile()).toBeUndefined();
			} finally {
				release.resolve();
			}
			const settled = await handoff;
			expect(settled).toMatchObject({
				kind: "failed",
				terminal: {
					stopReason: "error",
					failureSource: "local",
					content: [],
					errorMessage: `senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`,
				},
			});
			expect(phases).toEqual(["prompt", "memory:toolUse", "memory:toolResult", "memory:error"]);
			expect((await manager.buildSessionContext()).messages.map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"assistant",
			]);
		} finally {
			release.resolve();
			harness.cleanup();
		}
	});
});

describe("mistral-sub turn", () => {
	const update = (text: string, messageId?: string, sessionId?: string, type = "text") => ({
		sessionId,
		messageId,
		sessionUpdate: "agent_message_chunk",
		content: { text, type },
	});
	const readRecord = 'TOOL_CALL read {"path":"notes.md"}';
	it.each([
		{
			label: "one known contiguous entry",
			updates: [update("FINAL_", "a"), update("ANSWER\nok", "a")],
			body: "ok",
			starts: 1,
		},
		{
			label: "foreign header with the same message ID",
			updates: [update("TOOL_ACTIONS\n", "a", "foreign"), update(readRecord, "a")],
			starts: 2,
		},
		{ label: "anonymous declaration", updates: [update(FINAL + "ok")], starts: 2 },
		{
			label: "anonymous whole JSON data",
			updates: [update(' {"ok":'), update(" true} \n")],
			body: ' {"ok": true} \n',
			starts: 1,
		},
		{
			label: "noncontiguous reuse of an ID",
			updates: [update("TOOL_", "a"), update("then", "b"), update("ACTIONS\n" + readRecord, "a")],
			starts: 2,
		},
		{
			label: "nontext barrier with the same ID",
			updates: [update("FINAL_", "a"), update("", "a", undefined, "image"), update("ANSWER\nok", "a")],
			starts: 2,
		},
		{
			label: "ordinary narration before an independent terminal frame",
			updates: [update("Let me check.", "a"), update(FINAL + "ok", "b")],
			body: "ok",
			starts: 1,
		},
		{
			label: "foreign text-shaped nontext is not charged to overflow",
			updates: [update("x".repeat(1_000_001), "a", "foreign", "image"), update(FINAL + "ok", "a")],
			body: "ok",
			starts: 1,
		},
	])("settles only eligible entry provenance: $label", async ({ updates, body, starts }) => {
		const peer = exact([{ updates }]);
		stubLane(peer);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(spawnCount(peer.spawnLog)).toBe(starts);
		expect(events.filter((event) => event.type === "toolcall_start")).toEqual([]);
		if (body === undefined) {
			expect(message).toMatchObject({
				stopReason: "error",
				errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/invalid_reply",
			});
			expect(events.filter((event) => event.type === "text_start")).toEqual([]);
		} else {
			expect(message?.stopReason).toBe("stop");
			expect(message?.content.at(-1)).toEqual({ type: "text", text: body });
		}
	});

	it.each([
		{ stop: "max_tokens", cause: "max_tokens" },
		{ stop: "max_turn_requests", cause: "max_turn_requests" },
		{ stop: "refusal", cause: "peer_refusal" },
		{ stop: "cancelled", cause: "cancelled" },
		{ stop: null, cause: "unknown_stop" },
		{ stop: "HTTP 503", cause: "unknown_stop" },
	])("lets $cause veto an otherwise runnable declaration", async ({ stop, cause }) => {
		const peer = exact([{ text: ACTIONS + readRecord, response: { result: { stopReason: stop } } }]);
		stubLane(peer);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(spawnCount(peer.spawnLog)).toBe(1);
		expect(message).toMatchObject({
			stopReason: cause === "cancelled" ? "aborted" : "error",
			failureSource: "local",
			errorMessage: `senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/${cause}`,
		});
		expect(events.filter((event) => event.type === "toolcall_start" || event.type === "text_start")).toEqual([]);
	});

	it("counts direct nontext fields before eligibility and retains no runnable prefix on overflow", async () => {
		const peer = exact([
			{ updates: [update("x".repeat(1_000_001), "a", undefined, "image")], text: ACTIONS + readRecord },
		]);
		stubLane(peer);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(spawnCount(peer.spawnLog)).toBe(1);
		expect(message?.errorMessage).toBe("senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/overflow");
		expect(events.filter((event) => event.type === "toolcall_start")).toEqual([]);
	});

	it("reaps the child and withholds a host call when aborted during session close", async () => {
		const dir = tempDir("mistral-sub-close-");
		const receipt = join(dir, "close");
		const fake = exact([{ text: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}' }], receipt);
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
		const fake = exact([
			{
				updates: [
					{ sessionUpdate: "agent_thought_chunk", content: { text: "prefix " + marker.slice(0, 5) } },
					{ sessionUpdate: "agent_thought_chunk", content: { text: marker.slice(5) + " suffix" } },
				],
				text: FINAL + "Ready. " + marker,
			},
		]);
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", marker);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(message?.stopReason).toBe("stop");
		expect(JSON.stringify(events)).not.toContain(marker);
		expect(thinkingOf(events)).not.toContain("prefix");
		expect(message?.content).toContainEqual({ type: "text", text: "Ready. [REDACTED]" });
	});

	it("redacts decoded credential echoes in host tool arguments before emitting them", async () => {
		const marker = "qa-canary-qa";
		const fake = exact([
			{
				text:
					ACTIONS +
					'TOOL_CALL read {"path":"\\u0071a-canary-qa","nested":[{"\\u0071a-canary-qa":"\\u0071a-canary-qa"}]}',
			},
		]);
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
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("list the files", [])));
		expect(message?.stopReason).toBe("stop");
		const reply = "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n";
		expect(message?.content).toEqual([
			{ type: "thinking", thinking: "Vibe request 1.1" },
			{ type: "text", text: reply },
		]);
		expect(message?.usage).toMatchObject({ input: 11, output: 4, totalTokens: 15 });
		expect(events.filter((event) => event.type === "thinking_delta")).toEqual([]);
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
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go", [])));
		expect(message?.stopReason).toBe("error");
		expect(message?.errorMessage).toContain("Vibe authentication required: run vibe --setup");
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});

	it("lets Vibe resolve its login when neither an environment key nor dotenv file exists", async () => {
		const fake = fakeVibeAcp("config");
		stubLane(fake);
		vi.stubEnv("MISTRAL_API_KEY", undefined);
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go", [])));
		expect(message?.stopReason).toBe("stop");
		expect(spawnCount(fake.spawnLog)).toBe(1);
		expect(message?.content).toContainEqual({
			type: "text",
			text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n",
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
				const { message } = await collect(streamMistralSub(fakeModel(), userContext("go", [])));
				expect(message?.stopReason).toBe("stop");
				expect(message?.content).toContainEqual({
					type: "text",
					text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n",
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
		const { message } = await collect(streamMistralSub(fakeModel(), userContext("go", [])));
		expect(message?.stopReason).toBe("stop");
		const home = vibeHomeFor(getAgentDir(), MODEL_ID);
		expect(readlinkSync(join(home, ".env"))).toBe(store);
		expect(readFileSync(fake.envLog, "utf8")).toBe(`${home}\n-\n`);
	});

	it("preserves the historical correction selector but does not revive the old raw action language", async () => {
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
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("read notes.md")));
		expect(message?.errorMessage).toBe("senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/invalid_reply");
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(events.some((event) => event.type === "toolcall_start" || event.type === "text_start")).toBe(false);
	});

	it("repairs a malformed action exactly once using the typed defect and no prior draft", async () => {
		const fake = exact([
			{ when: "Settlement correction: malformed_arguments.", text: ACTIONS + 'TOOL_CALL read {"path":"notes.md"}' },
			{ text: ACTIONS + 'TOOL_CALL read {"path":' },
		]);
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("read notes.md")));
		expect(message?.stopReason).toBe("toolUse");
		expect(message?.content.at(-1)).toMatchObject({
			type: "toolCall",
			name: "read",
			arguments: { path: "notes.md" },
		});
		expect(events.filter((event) => event.type === "toolcall_start")).toHaveLength(1);
		expect(spawnCount(fake.spawnLog)).toBe(2);
	});

	it("ends the turn loudly when every correction still yields no usable call", async () => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply", 'TOOL_CALL image_gen {"prompt":"x"}']));
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toBe("senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/invalid_reply");
		expect(spawnCount(fake.spawnLog)).toBe(2);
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
		expect(message?.content.map((block) => block.type)).toEqual(["thinking", "thinking"]);
		expect(spawnCount(fake.spawnLog)).toBe(2);
	});

	it("ends the turn loudly when every reply stays empty", async () => {
		const fake = fakeVibeAcp("scripted", scriptFile(["@reply"]));
		stubLane(fake);
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go")));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toBe("senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/invalid_reply");
		expect(spawnCount(fake.spawnLog)).toBe(2);
	});

	it.each([
		"Let me check: six times seven is 42.",
		"Let me explain: the answer is 42 because 6 times 7 equals 42.",
		"Let me explain, six groups of seven make 42.",
		"Let me show the grouping. Six groups of seven make 42.",
		"I'll check the multiplication. Six times seven is 42.",
		'The example identifier is NOT_A_TOOL_CALL{"type":"read","path":"notes.md"}',
		'return {"ok":true}',
	])("rejects raw prose, then delivers only the framed correction: %s", async (answer) => {
		const fake = exact([{ when: "Settlement correction: unclassified.", text: FINAL + answer }, { text: answer }]);
		stubLane(fake);
		const { message, events } = await collect(streamMistralSub(fakeModel(), userContext("What is 6 times 7?")));
		expect(message?.stopReason).toBe("stop");
		expect(message?.content.filter((item) => item.type !== "thinking")).toEqual([{ type: "text", text: answer }]);
		expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
		expect(spawnCount(fake.spawnLog)).toBe(2);
	});

	it("runs only the calls whose tool is active for the request", async () => {
		const fake = exact([{ text: ACTIONS + 'TOOL_CALL read {"path":"x"}\nTOOL_CALL bash {"command":"ls"}' }]);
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
		const fake = exact([{ text: ACTIONS + 'TOOL_CALL{"type":"read","path":"notes.md"}' }]);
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
		expect(message?.errorMessage).toMatch(/^session\/prompt timed out after \d+ms$/);
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(events.filter((event) => event.type === "thinking_end").map((event) => event.content)).toEqual([
			"Vibe request 1.1",
			"Vibe request 1.2",
		]);
	});

	it("starts no further attempt once the turn budget is spent", async () => {
		const fake = fakeVibeAcp("hang");
		stubLane(fake);
		const budget: MistralSubBudget = { attemptDeadlineMs: 300, turnBudgetMs: 360, minAttemptMs: 100 };
		const { events, message } = await collect(streamMistralSub(fakeModel(), userContext("go"), undefined, budget));
		expect(events.at(-1)?.type).toBe("error");
		expect(message?.errorMessage).toBe("senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/budget");
		expect(spawnCount(fake.spawnLog)).toBe(1);
		expect(events.filter((event) => event.type === "thinking_end")).toHaveLength(1);
	});

	it.each([
		{ mode: "no-init", operation: "initialize", innerTimeout: 10_000 },
		{ mode: "config-stall", operation: "session/set_config_option", innerTimeout: 30_000 },
	])("retries a stalled $operation before the default attempt deadline", async ({ mode, operation, innerTimeout }) => {
		const fake = fakeVibeAcp(mode);
		stubLane(fake);
		const speed = 100;
		const clock = {
			now: () => performance.now() * speed,
			wake: (wake: () => void, delay: number) => {
				const timer = setTimeout(wake, delay / speed);
				return () => clearTimeout(timer);
			},
		};
		const { message } = await collect(
			streamMistralSub(fakeModel(), userContext("go"), undefined, { ...DEFAULT_MISTRAL_SUB_BUDGET, clock }),
		);
		expect(message?.stopReason).toBe("error");
		expect(spawnCount(fake.spawnLog)).toBe(2);
		expect(message?.errorMessage).toBe(`${operation} timed out after ${innerTimeout}ms`);
	});

	it("defaults to bounds that allow a full attempt and its retry under the host's idle bound", () => {
		expect(DEFAULT_MISTRAL_SUB_BUDGET).toMatchObject({
			attemptDeadlineMs: 120_000,
			turnBudgetMs: 300_000,
			minAttemptMs: 20_000,
		});
	});

	it("reports matching activity without streaming rejected drafts or native titles", async () => {
		const fake = exact([
			{
				updates: [
					{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private draft" } },
					{ sessionUpdate: "tool_call", toolCallId: "not-a-host-call", title: "raw native title" },
				],
				text: FINAL + "ok",
			},
		]);
		stubLane(fake);
		let activity = 0;
		const stream = streamMistralSub(fakeModel(), userContext("go"), {
			onTransportActivity: () => {
				activity++;
			},
		});
		const { events, message } = await collect(stream);
		expect(message?.stopReason).toBe("stop");
		expect(activity).toBeGreaterThan(1);
		expect(events.filter((event) => event.type === "done")).toHaveLength(1);
		expect(events.filter((event) => event.type === "thinking_delta" || event.type === "toolcall_start")).toEqual([]);
		expect(JSON.stringify(events)).not.toMatch(/private draft|raw native title/);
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
		const message = await runtime.streamSimple(model, userContext("go", [])).result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "Vibe request 1.1" },
			{ type: "text", text: "CONFIG model=mistral-large-4-0 type=-\nCONFIG max_turns=8 type=-\n" },
		]);
		expect(spawnCount(fake.spawnLog)).toBe(1);
	});
});
