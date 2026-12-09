/**
 * A project trust withdrawn in the middle of a turn takes effect at the very next gated action of that same turn: the
 * next project hook dispatch and the next connect of a project MCP server are refused. Withdrawn either by the session's
 * own decision or by a "Do not trust" saved to the trust store in this process, which invalidates every cached trust of
 * the folder at once.
 */
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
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

type Withdrawal = "saved Do not trust" | "session decision";
type Session = Awaited<ReturnType<typeof openSession>>;

async function withdraw(how: Withdrawal, folder: Folder, session: Session): Promise<void> {
	if (how === "saved Do not trust") await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
	else session.settingsManager.setProjectTrusted(false);
}

describe("a trust withdrawn mid-turn refuses the same turn's next gated action", () => {
	it.each<Withdrawal>(["saved Do not trust", "session decision"])("withdrawn by a %s", async (how) => {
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
	it.each<Withdrawal>(["saved Do not trust", "session decision"])(
		"refuses the next call of its tools, withdrawn by a %s",
		async (how) => {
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
		},
	);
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
