/**
 * A session that counted as trusted only because its folder held nothing that asks for trust has made no decision.
 * Project hooks, MCP servers, settings or websearch config that appear in that folder during the session do not take
 * effect under it: the trust fails closed at the next gated action, which reads it fresh (the hook dispatch, the MCP or
 * websearch config load), and the next reload asks for a decision through the session's trust
 * UI (a client with no UI stays untrusted). A global hook trust entry never vouches for an untrusted folder's hooks.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMcpConfig } from "../../../src/core/extensions/builtin/mcp/config.ts";
import { loadWebsearchConfig } from "../../../src/core/extensions/builtin/websearch/websearch/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import {
	addTrustedPromptHook,
	answeringTrustContext,
	cleanUpAfterEach,
	emptyRepo,
	extensionModule,
	type Folder,
	openSession,
} from "./project-trust-scope-support.ts";

cleanUpAfterEach();

type Session = Awaited<ReturnType<typeof openSession>>;

/** Writes one kind of project config into the folder; `took` reports whether it took effect in the session. */
const kinds: Record<string, (folder: Folder) => { took: (session: Session) => Promise<boolean> }> = {
	hooks: (folder) => {
		const marker = addTrustedPromptHook(folder);
		return {
			took: async (session) => {
				await session.prompt("hello");
				return existsSync(marker);
			},
		};
	},
	mcp: (folder) => {
		mkdirSync(folder.configDir, { recursive: true });
		writeFileSync(
			join(folder.configDir, "mcp.json"),
			JSON.stringify({ mcpServers: { late: { command: process.execPath, args: ["-e", ""] } } }),
		);
		return {
			took: async (session) => {
				const projectTrusted = await session.settingsManager.refreshProjectTrust();
				return (
					loadMcpConfig({ cwd: folder.cwd, agentDir: folder.agentDir, projectTrusted }).servers.late?.state ===
					"enabled"
				);
			},
		};
	},
	settings: (folder) => {
		const marker = extensionModule(folder, join(folder.configDir, "ext", "index.mjs"));
		writeFileSync(join(folder.configDir, "settings.json"), JSON.stringify({ extensions: ["ext/index.mjs"] }));
		return { took: async () => existsSync(marker) };
	},
	websearch: (folder) => {
		mkdirSync(folder.configDir, { recursive: true });
		const path = join(folder.configDir, "websearch.json");
		writeFileSync(path, JSON.stringify({ provider: "brave", apiKey: "dummy" }));
		return {
			took: async (session) => {
				const projectTrusted = await session.settingsManager.refreshProjectTrust();
				const loaded = await loadWebsearchConfig({ cwd: folder.cwd, homeDir: folder.scratch, projectTrusted });
				return loaded.source === path;
			},
		};
	},
};

const rows = Object.keys(kinds).flatMap((kind) =>
	(["with a trust UI", "with no trust UI"] as const).flatMap((mode) =>
		([true, false] as const).map((reload) => ({ kind, mode, reload })),
	),
);

describe("project config that appears during a session that made no decision waits for one", () => {
	it.each(rows)("$kind, $mode, reload: $reload", async ({ kind, mode, reload }) => {
		const folder = emptyRepo();
		const ui = mode === "with a trust UI" ? answeringTrustContext(folder.cwd, "decline") : undefined;
		const session = await openSession(folder, ui === undefined ? {} : { trustContext: ui.context });
		const written = kinds[kind](folder);
		if (reload) await session.reload();
		const took = await written.took(session);
		expect({
			trusted: await session.settingsManager.refreshProjectTrust(),
			took,
			asked: ui?.prompts.length ?? 0,
		}).toEqual({ trusted: false, took: false, asked: reload && ui !== undefined ? 1 : 0 });
	});

	it("runs the new project hook once the reload's question is answered with trust", async () => {
		const folder = emptyRepo();
		const ui = answeringTrustContext(folder.cwd, "trust");
		const session = await openSession(folder, { trustContext: ui.context });
		const marker = addTrustedPromptHook(folder);
		await session.reload();
		await session.prompt("hello");
		expect({
			asked: ui.prompts.length,
			trusted: session.settingsManager.isProjectTrusted(),
			ran: existsSync(marker),
		}).toEqual({
			asked: 1,
			trusted: true,
			ran: true,
		});
	});

	it("runs project hooks added during a session the person trusted with --approve", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder, { trustArgs: ["--approve"] });
		const marker = addTrustedPromptHook(folder);
		await session.prompt("hello");
		expect(existsSync(marker)).toBe(true);
	});

	it("reloads no project settings that appeared during the session", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			trustLapsesWithProjectResources: true,
		});
		mkdirSync(folder.configDir, { recursive: true });
		writeFileSync(join(folder.configDir, "settings.json"), JSON.stringify({ hideThinkingBlock: true }));
		await settings.reload();
		expect(settings.getHideThinkingBlock()).toBe(false);
	});

	it("keeps a decision made during the session, such as switching to Full access, when content appears later", () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			trustLapsesWithProjectResources: true,
		});
		settings.setProjectTrusted(true);
		addTrustedPromptHook(folder);
		expect(settings.isProjectTrusted()).toBe(true);
	});
});

describe("a global hook trust entry and an untrusted folder", () => {
	it("does not run the untrusted folder's hook that a global hooks-state entry matches", async () => {
		const folder = emptyRepo();
		const marker = addTrustedPromptHook(folder, "global");
		const session = await openSession(folder);
		await session.prompt("hello");
		expect({ trusted: session.settingsManager.isProjectTrusted(), ran: existsSync(marker) }).toEqual({
			trusted: false,
			ran: false,
		});
	});
});
