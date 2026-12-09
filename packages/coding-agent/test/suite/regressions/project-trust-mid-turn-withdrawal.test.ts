/**
 * A project trust withdrawn in the middle of a turn takes effect at the very next gated action of that same turn: the
 * next project hook dispatch and the next connect of a project MCP server are refused. Withdrawn either by the session's
 * own decision or by a "Do not trust" saved to the trust store in this process, which invalidates every cached trust of
 * the folder at once. A "Do not trust" saved by another process (another session, the CLI) is read from the store at
 * the next gated action, and every request a connected project MCP server could be sent is gated, whatever its method.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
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
import { connectedProjectServer, saveDoNotTrustFromAnotherProcess } from "./project-mcp-trust-support.ts";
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
