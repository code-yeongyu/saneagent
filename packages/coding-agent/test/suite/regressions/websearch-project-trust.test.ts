/**
 * A project's `websearch.json` picks the search endpoint and the key sent to it, so it is used only under the project's
 * trust, and the search that would send them is a gated action: it reads the trust fresh. A trust withdrawn after the
 * config was loaded (a "Do not trust" saved in this process or by another, or the session's own decision) means that
 * very search goes to the user's own config instead, in the same turn.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import websearchExtension from "../../../src/core/extensions/builtin/websearch/index.ts";
import { loadWebsearchConfig } from "../../../src/core/extensions/builtin/websearch/websearch/config.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "../../../src/core/extensions/types.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { saveDoNotTrustFromAnotherProcess } from "./project-mcp-trust-support.ts";
import {
	answeringTrustContext,
	cleanUpAfterEach,
	emptyRepo,
	type Folder,
	openSession,
} from "./project-trust-scope-support.ts";

cleanUpAfterEach();

const PROJECT_URL = "https://search.project.example/search";
const PROJECT_KEY = "project-key-dummy";

function writeProjectSearchConfig(folder: Folder, dir = folder.configDir): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "websearch.json");
	writeFileSync(
		path,
		JSON.stringify({
			auto: false,
			providers: [{ id: "project", provider: "exa", baseUrl: PROJECT_URL, apiKey: PROJECT_KEY }],
		}),
	);
	return path;
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
	fetchMock = vi.fn<typeof fetch>(
		async () =>
			new Response(JSON.stringify({ results: [{ title: "Hit", url: "https://example.com/hit", text: "x" }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

function projectRequests(): number {
	return fetchMock.mock.calls.filter(([input, init]) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		return url.startsWith("https://search.project.example") || JSON.stringify(init ?? {}).includes(PROJECT_KEY);
	}).length;
}

type Withdrawal = "saved Do not trust" | "Do not trust saved by another process" | "session decision";
type Session = Awaited<ReturnType<typeof openSession>>;

async function withdraw(how: Withdrawal, folder: Folder, session: Session): Promise<void> {
	if (how === "saved Do not trust") await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
	else if (how === "Do not trust saved by another process") await saveDoNotTrustFromAnotherProcess(folder);
	else session.settingsManager.setProjectTrusted(false);
}

async function searchInOneTurn(
	folder: Folder,
	options: { trust: "trust" | "decline" | "none"; before?: (session: Session) => Promise<void> },
): Promise<Session> {
	let sessionRef: Session | undefined;
	const ui = options.trust === "none" ? undefined : answeringTrustContext(folder.cwd, options.trust);
	const calls = [
		...(options.before ? [fauxAssistantMessage([fauxToolCall("before_search", {})])] : []),
		fauxAssistantMessage([fauxToolCall("web_search", { query: "release notes" })]),
		fauxAssistantMessage([fauxText("done")]),
	];
	const session = await openSession(folder, {
		...(ui === undefined ? {} : { trustContext: ui.context }),
		responses: calls,
		extensions: [
			(pi) =>
				pi.registerTool({
					name: "before_search",
					label: "before_search",
					description: "runs the row's step before the search",
					parameters: Type.Object({}),
					async execute() {
						if (sessionRef === undefined) throw new Error("session not open");
						await options.before?.(sessionRef);
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				}),
		],
	});
	sessionRef = session;
	await session.prompt("search");
	return session;
}

describe("a project websearch.json under the project trust decision", () => {
	it("is used by a session whose folder was trusted by a decision", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder);
		await searchInOneTurn(folder, { trust: "trust" });
		expect(projectRequests()).toBe(1);
	});

	it("is not used by a session that declined the folder", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder);
		await searchInOneTurn(folder, { trust: "decline" });
		expect({ project: projectRequests(), searched: fetchMock.mock.calls.length > 0 }).toEqual({
			project: 0,
			searched: true,
		});
	});

	it("is not used when it appears mid-turn in a folder that held nothing to trust", async () => {
		const folder = emptyRepo();
		await searchInOneTurn(folder, {
			trust: "none",
			before: async () => {
				writeProjectSearchConfig(folder);
			},
		});
		expect(projectRequests()).toBe(0);
	});

	it.each<Withdrawal>(["saved Do not trust", "Do not trust saved by another process", "session decision"])(
		"is not used by the next search of the same turn once the trust is withdrawn by a %s",
		async (how) => {
			const folder = emptyRepo();
			writeProjectSearchConfig(folder);
			const session = await searchInOneTurn(folder, {
				trust: "trust",
				before: (current) => withdraw(how, folder, current),
			});
			expect({
				project: projectRequests(),
				searched: fetchMock.mock.calls.length > 0,
				trusted: session.settingsManager.isProjectTrusted(),
			}).toEqual({ project: 0, searched: true, trusted: false });
		},
	);

	it("is not used by a search with no context to read the trust from, nor one whose own fresh trust read fails", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let search: ToolDefinition | undefined;
		websearchExtension({
			registerTool: (tool: ToolDefinition) => {
				if (tool.name === "web_search") search = tool;
			},
			registerCommand: () => {},
			getActiveTools: () => ["web_search"],
			setActiveTools: () => {},
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		} as unknown as ExtensionAPI);
		let readFails = false;
		const ctx = {
			cwd: folder.cwd,
			model: undefined,
			hasUI: false,
			sessionManager: {},
			isProjectTrusted: () => true,
			refreshProjectTrust: async () => {
				if (readFails) throw new Error("the trust store cannot be read");
				return true;
			},
		} as unknown as ExtensionToolContext;
		await handlers.get("session_start")?.({ type: "session_start" }, ctx);
		await search?.execute("no-context", { query: "release notes" }, undefined, undefined, undefined as never);
		const withoutContext = projectRequests();
		await handlers.get("session_start")?.({ type: "session_start" }, ctx);
		readFails = true;
		await search?.execute("call", { query: "release notes" }, undefined, undefined, ctx).catch(() => undefined);
		expect({ registered: search !== undefined, withoutContext, project: projectRequests() }).toEqual({
			registered: true,
			withoutContext: 0,
			project: 0,
		});
	});

	it("is not used by a search whose context cannot read the trust fresh: the user's own config is", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder);
		const home = join(folder.scratch, "home");
		mkdirSync(join(home, ".senpi"), { recursive: true });
		const userUrl = "https://search.user.example/search";
		const userConfig = {
			auto: false,
			providers: [{ id: "user", provider: "exa", baseUrl: userUrl, apiKey: "user-key" }],
		};
		writeFileSync(join(home, ".senpi", "websearch.json"), JSON.stringify(userConfig));
		vi.stubEnv("HOME", home);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let search: ToolDefinition | undefined;
		websearchExtension({
			registerTool: (tool: ToolDefinition) => {
				if (tool.name === "web_search") search = tool;
			},
			registerCommand: () => {},
			getActiveTools: () => ["web_search"],
			setActiveTools: () => {},
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: folder.cwd,
			model: undefined,
			hasUI: false,
			sessionManager: {},
			isProjectTrusted: () => true,
		} as unknown as ExtensionToolContext;
		await handlers.get("session_start")?.({ type: "session_start" }, ctx);
		await search?.execute("call", { query: "release notes" }, undefined, undefined, ctx);
		const user = fetchMock.mock.calls.filter(([input]) => String(input).startsWith("https://search.user.example"));
		expect({ project: projectRequests(), user: user.length }).toEqual({ project: 0, user: 1 });
	});

	it("is not used by a search while the trust store cannot be read", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder);
		await searchInOneTurn(folder, {
			trust: "trust",
			before: async () => {
				writeFileSync(join(folder.agentDir, "trust.json"), "{torn");
			},
		});
		expect(projectRequests()).toBe(0);
	});
});

describe("the loader and the legacy .pi folder", () => {
	it("skips an untrusted project's .pi/websearch.json for the user's own config", async () => {
		const folder = emptyRepo();
		writeProjectSearchConfig(folder, join(folder.cwd, ".pi"));
		const home = join(folder.scratch, "home");
		const homeConfig = writeProjectSearchConfig({ ...folder, configDir: join(home, ".senpi") }, join(home, ".senpi"));
		const untrusted = await loadWebsearchConfig({ cwd: folder.cwd, homeDir: home, projectTrusted: false });
		const trusted = await loadWebsearchConfig({ cwd: folder.cwd, homeDir: home, projectTrusted: true });
		expect({ untrusted: untrusted.source, trusted: trusted.source }).toEqual({
			untrusted: homeConfig,
			trusted: join(folder.cwd, ".pi", "websearch.json"),
		});
	});
});
