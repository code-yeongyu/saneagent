/**
 * A project trust withdrawn in the middle of a turn takes effect at the very next gated action of that same turn: the
 * next project hook dispatch and the next connect of a project MCP server are refused. Withdrawn either by the session's
 * own decision or by a "Do not trust" saved to the trust store in this process, which invalidates every cached trust of
 * the folder at once. A "Do not trust" saved by another process (another session, the CLI) is read from the store at
 * the next gated action, and every request a connected project MCP server could be sent is gated, whatever its method.
 */
import { execFile } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ClientRequestSchema, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { completeMcpArgument } from "../../../src/core/extensions/builtin/mcp/completion.ts";
import type { ServerConnection } from "../../../src/core/extensions/builtin/mcp/connection.ts";
import { registerMcpPromptCommands } from "../../../src/core/extensions/builtin/mcp/prompts.ts";
import { readMcpResourceAsText } from "../../../src/core/extensions/builtin/mcp/resources.ts";
import { getMcpService, resetMcpServiceForTests } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import {
	awaitMcpConnected,
	readCounter,
	stdioServer,
	writeProjectConfig,
} from "../../mcp/fixtures/service-lifecycle.ts";
import {
	addTrustedPromptHook,
	answeringTrustContext,
	cleanUpAfterEach,
	emptyRepo,
	type Folder,
	openSession,
} from "./project-trust-scope-support.ts";

cleanUpAfterEach();
afterEach(async () => {
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
});

type Withdrawal = "saved Do not trust" | "Do not trust saved by another process" | "session decision";
type Session = Awaited<ReturnType<typeof openSession>>;
const withdrawals: readonly Withdrawal[] = [
	"saved Do not trust",
	"Do not trust saved by another process",
	"session decision",
];

const execFileAsync = promisify(execFile);
const saveDoNotTrustScript = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "save-do-not-trust.ts");

/** Saves "Do not trust" for the folder from a process of its own, as another session or the CLI writes the store. */
async function saveDoNotTrustFromAnotherProcess(folder: Folder): Promise<void> {
	await execFileAsync(process.execPath, [saveDoNotTrustScript, folder.agentDir, folder.cwd]);
}

async function withdraw(how: Withdrawal, folder: Folder, session: Session): Promise<void> {
	if (how === "saved Do not trust") await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
	else if (how === "Do not trust saved by another process") await saveDoNotTrustFromAnotherProcess(folder);
	else session.settingsManager.setProjectTrusted(false);
}

describe("a trust withdrawn mid-turn refuses the same turn's next gated action", () => {
	it.each<Withdrawal>(withdrawals)("withdrawn by a %s", async (how) => {
		const folder = emptyRepo();
		const hookMarker = addTrustedPromptHook(folder, "project", "PostToolUse");
		const spawns = join(folder.scratch, "spawns");
		writeProjectConfig(folder.cwd, { fx: { ...stdioServer(["--spawn-counter-file", spawns]), exposure: "direct" } });
		let sessionRef: Session | undefined;
		let reconnect: "connected" | "refused" | undefined;
		const ui = answeringTrustContext(folder.cwd, "trust");
		const session = await openSession(folder, {
			trustContext: ui.context,
			responses: [
				fauxAssistantMessage([fauxToolCall("withdraw_trust", {})]),
				fauxAssistantMessage([fauxText("done")]),
			],
			extensions: [
				(pi) =>
					pi.registerTool({
						name: "withdraw_trust",
						label: "withdraw_trust",
						description: "withdraws the project trust, then reconnects the project MCP server",
						parameters: Type.Object({}),
						async execute() {
							if (sessionRef === undefined) throw new Error("session not open");
							await withdraw(how, folder, sessionRef);
							reconnect = await getMcpService()
								.reconnectServer("fx")
								.then(
									() => "connected" as const,
									() => "refused" as const,
								);
							return { content: [{ type: "text", text: "withdrawn" }], details: {} };
						},
					}),
			],
		});
		sessionRef = session;
		await awaitMcpConnected(getMcpService(), "fx");
		const spawnsBefore = await readCounter(spawns);

		await session.prompt("go");

		expect({
			trustedAtOpen: ui.prompts.length,
			spawnsBefore,
			reconnect,
			spawnsAfter: await readCounter(spawns),
			hookRan: existsSync(hookMarker),
			trusted: session.settingsManager.isProjectTrusted(),
		}).toEqual({
			trustedAtOpen: 1,
			spawnsBefore: 1,
			reconnect: "refused",
			spawnsAfter: 1,
			hookRan: false,
			trusted: false,
		});
	});
});

describe("a project MCP server already connected when the trust is withdrawn", () => {
	it.each<Withdrawal>(withdrawals)("refuses the next call of its tools, withdrawn by a %s", async (how) => {
		const folder = emptyRepo();
		const calls = join(folder.scratch, "calls");
		writeProjectConfig(folder.cwd, {
			fx: { ...stdioServer(["--call-counter-file", calls]), exposure: "direct" },
		});
		let sessionRef: Session | undefined;
		const ui = answeringTrustContext(folder.cwd, "trust");
		const session = await openSession(folder, {
			trustContext: ui.context,
			responses: [
				fauxAssistantMessage([fauxToolCall("mcp_fx_tool_1", { value: "before" })]),
				fauxAssistantMessage([fauxToolCall("withdraw_trust", {})]),
				fauxAssistantMessage([fauxToolCall("mcp_fx_tool_1", { value: "after" })]),
				fauxAssistantMessage([fauxText("done")]),
			],
			extensions: [
				(pi) =>
					pi.registerTool({
						name: "withdraw_trust",
						label: "withdraw_trust",
						description: "withdraws the project trust",
						parameters: Type.Object({}),
						async execute() {
							if (sessionRef === undefined) throw new Error("session not open");
							await withdraw(how, folder, sessionRef);
							return { content: [{ type: "text", text: "withdrawn" }], details: {} };
						},
					}),
			],
		});
		sessionRef = session;
		await awaitMcpConnected(getMcpService(), "fx");
		await getMcpService().whenAttachSettled(10_000);
		expect(session.getAllTools().map(({ name }) => name)).toContain("mcp_fx_tool_1");

		await session.prompt("go");

		const results = session.messages.flatMap((message) =>
			message.role === "toolResult" && message.toolName === "mcp_fx_tool_1"
				? [
						{
							isError: message.isError,
							refusedAsUntrusted: JSON.stringify(message.content).includes("not trusted"),
						},
					]
				: [],
		);
		expect({ trustedAtOpen: ui.prompts.length, results, serverCalls: await readCounter(calls) }).toEqual({
			trustedAtOpen: 1,
			results: [
				{ isError: false, refusedAsUntrusted: false },
				{ isError: true, refusedAsUntrusted: true },
			],
			serverCalls: 1,
		});
	});
});

/** A project MCP server connected for a folder the session trusts, every request it receives logged. */
async function connectedProjectServer(extraArgs: readonly string[] = []): Promise<{
	folder: Folder;
	settings: SettingsManager;
	connection: ServerConnection;
	sent: (method: string) => Promise<number>;
}> {
	const folder = emptyRepo();
	const requests = join(folder.scratch, "requests.jsonl");
	writeProjectConfig(folder.cwd, {
		fx: { ...stdioServer(["--request-log", requests, ...extraArgs]), exposure: "direct" },
	});
	const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
	const service = getMcpService();
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{
			cwd: folder.cwd,
			isProjectTrusted: () => settings.isProjectTrusted(),
			refreshProjectTrust: () => settings.refreshProjectTrust(),
		},
		undefined,
		{ agentDir: folder.agentDir, projectTrusted: true },
	);
	await awaitMcpConnected(service, "fx");
	const connection = service.getConnection("fx");
	if (connection === undefined) throw new Error("fx has no connection");
	const sent = async (method: string) => {
		const log = await readFile(requests, "utf8").catch(() => "");
		return log
			.split("\n")
			.filter((line) => line.length > 0)
			.filter((line) => (JSON.parse(line) as { method: string }).method === method).length;
	};
	return { folder, settings, connection, sent };
}

describe("a project MCP server already connected when another process withdraws the trust", () => {
	it("refuses the next resources/read", async () => {
		const { folder, connection, sent } = await connectedProjectServer();
		const read = () =>
			readMcpResourceAsText(
				{ server: "fx", connection, resources: [], resourceTemplates: [] },
				"fixture://resource/one",
			).then(
				(text) => (text.includes("resource body for fixture://resource/one") ? "answered" : text),
				(error: unknown) => (String(error).includes("not trusted") ? "refused as untrusted" : String(error)),
			);
		const before = await read();
		await saveDoNotTrustFromAnotherProcess(folder);
		const after = await read();
		expect({ before, after, reads: await sent("resources/read") }).toEqual({
			before: "answered",
			after: "refused as untrusted",
			reads: 1,
		});
	});

	it("refuses the next prompts/get", async () => {
		const { folder, connection, sent } = await connectedProjectServer();
		type Command = { handler: (args: string, ctx: never) => Promise<void> };
		const commands = new Map<string, Command>();
		const registrar = { registerCommand: (name: string, options: Command) => commands.set(name, options) };
		registerMcpPromptCommands(registrar as never, [
			{
				server: "fx",
				connection,
				prompts: [{ name: "fixture_prompt", arguments: [{ name: "name", required: true }] }],
			},
		]);
		const run = async () => {
			const notices: string[] = [];
			let editorText = "";
			const ui = {
				input: async () => undefined,
				select: async () => undefined,
				notify: (message: string) => notices.push(message),
				setEditorText: (text: string) => {
					editorText = text;
				},
			};
			await commands.get("mcp:fx:fixture_prompt")?.handler("Ada", { ui } as never);
			return {
				editorFilled: editorText.length > 0,
				refusedAsUntrusted: notices.some((n) => n.includes("not trusted")),
			};
		};
		const before = await run();
		await saveDoNotTrustFromAnotherProcess(folder);
		const after = await run();
		expect({ before, after, gets: await sent("prompts/get") }).toEqual({
			before: { editorFilled: true, refusedAsUntrusted: false },
			after: { editorFilled: false, refusedAsUntrusted: true },
			gets: 1,
		});
	});

	it("keeps a session-only trust given over a Do not trust saved before the session opened", async () => {
		const folder = emptyRepo();
		await saveDoNotTrustFromAnotherProcess(folder);
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		expect(await settings.refreshProjectTrust()).toBe(true);
	});
});

/** Every request method the MCP SDK client can send, from its own schema: a method added later is gated or fails here. */
const clientRequestMethods: readonly string[] = ClientRequestSchema.options.map((option) => option.shape.method.value);

describe("every request a client can send to a project MCP server is gated by the project trust", () => {
	it("refuses each method while the project is untrusted, and sends nothing", async () => {
		const { settings, connection, sent } = await connectedProjectServer();
		settings.setProjectTrusted(false);
		const outcomes: Record<string, string> = {};
		const reached: Record<string, number> = {};
		for (const method of clientRequestMethods) {
			const before = await sent(method);
			outcomes[method] = await connection.client.request({ method, params: {} } as never, ResultSchema).then(
				() => "answered",
				(error: unknown) =>
					String(error).includes("not trusted") ? "refused" : `failed otherwise: ${String(error)}`,
			);
			reached[method] = (await sent(method)) - before;
		}
		expect({ outcomes, reached }).toEqual({
			outcomes: Object.fromEntries(clientRequestMethods.map((method) => [method, "refused"])),
			reached: Object.fromEntries(clientRequestMethods.map((method) => [method, 0])),
		});
		expect(clientRequestMethods).toContain("completion/complete");
	});

	it("asks an untrusted project server for no prompt argument completions", async () => {
		const { settings, connection, sent } = await connectedProjectServer(["--completions"]);
		const complete = () =>
			completeMcpArgument(connection, {
				ref: { type: "ref/prompt", name: "fixture_prompt" },
				argument: { name: "name", value: "A" },
			});
		const before = await complete();
		settings.setProjectTrusted(false);
		const after = await complete();
		expect({ before, after, completions: await sent("completion/complete") }).toEqual({
			before: ["Ada", "Alice"],
			after: [],
			completions: 1,
		});
	});
});

describe("the MCP connect gate reads the trust fresh", () => {
	it("refuses a project server once content lapsed an implicit trust, before any reload or turn", async () => {
		const folder = emptyRepo();
		const spawns = join(folder.scratch, "spawns");
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			trustLapsesWithProjectResources: true,
		});
		// The project config appears after the open; the cached trust has not seen it.
		writeProjectConfig(folder.cwd, { fx: { ...stdioServer(["--spawn-counter-file", spawns]), exposure: "direct" } });
		expect(settings.isProjectTrusted()).toBe(true);
		const service = getMcpService();
		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{
				cwd: folder.cwd,
				isProjectTrusted: () => settings.isProjectTrusted(),
				refreshProjectTrust: () => settings.refreshProjectTrust(),
			},
			undefined,
			{ agentDir: folder.agentDir, projectTrusted: true },
		);
		const reconnect = await service.reconnectServer("fx").then(
			() => "connected",
			() => "refused",
		);
		expect({ reconnect, spawned: existsSync(spawns), trusted: settings.isProjectTrusted() }).toEqual({
			reconnect: "refused",
			spawned: false,
			trusted: false,
		});
	});
});

describe("a Do not trust saved in this process invalidates the cached trust of the folder", () => {
	it("withdraws a decided trust at the next read, without a reload", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		expect(settings.isProjectTrusted()).toBe(true);
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
		expect(settings.isProjectTrusted()).toBe(false);
	});

	it("withdraws the trust of a folder under the one saved", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		await new ProjectTrustStore(folder.agentDir).set(folder.scratch, false);
		expect(settings.isProjectTrusted()).toBe(false);
	});

	it.each(["through the link", "through the real folder"] as const)(
		"withdraws the trust of a folder opened through a symlink, saved %s, before any probe",
		async (savedAs) => {
			const folder = emptyRepo();
			const link = join(folder.scratch, "link");
			symlinkSync(folder.cwd, link);
			const settings = SettingsManager.create(link, folder.agentDir, { projectTrusted: true });
			await new ProjectTrustStore(folder.agentDir).set(savedAs === "through the link" ? link : folder.cwd, false);
			// A cached reader (footer, service tier) reads first; the gate's fresh read follows.
			const cachedRead = settings.isProjectTrusted();
			expect({ cachedRead, gateRead: await settings.refreshProjectTrust() }).toEqual({
				cachedRead: false,
				gateRead: false,
			});
		},
	);

	it("keeps a trust the launch named (--approve)", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			projectTrustLocked: true,
		});
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
		expect(settings.isProjectTrusted()).toBe(true);
	});

	it("keeps the trust when what was saved is a trust", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, true);
		expect(settings.isProjectTrusted()).toBe(true);
	});
});
