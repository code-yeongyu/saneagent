// MCP resources (todo 39): utility tools registered only when a server lists
// resources; read maps text AND binary contents (guarded); reading a resource
// subscribes to it and resources/updated only marks it; @mcp: mentions inline the
// resource body while malformed/unknown mentions pass through with a notice.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import {
	createMcpResourceTools,
	expandMcpResourceMentions,
	type McpResourceServer,
	readMcpResourceAsText,
} from "../../src/core/extensions/builtin/mcp/resources.ts";
import { SharedMcpConnection } from "../../src/core/extensions/builtin/mcp/shared-connection.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	attach,
	awaitMcpTool,
	awaitMcpToolRegistration,
	capturingPi,
	mcpRoot as makeMcpRoot,
	registeredTool,
	testContext,
	textContent,
} from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer, type TestRoot, waitForCondition } from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

function mcpRoot(slug: string): TestRoot {
	return makeMcpRoot(slug, cleanupTasks);
}

type LoggedRequest = { method: string; params?: { uri?: string } };

/** One legacy stdio fixture behind a real connection; its request log is the observed boundary. */
function legacyFixture(slug: string, args: string[] = []) {
	const root = mcpRoot(slug);
	const requestLog = join(root.agentDir, "requests.jsonl");
	const options = {
		serverName: "fx",
		config: normalizeServer(stdioServer(["--tools", "1", "--request-log", requestLog, ...args])),
		logger: createMcpLogger("fx", { logDir: root.agentDir }),
	};
	const requests = (): LoggedRequest[] =>
		existsSync(requestLog)
			? readFileSync(requestLog, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as LoggedRequest)
			: [];
	const uris = (method: string) =>
		requests()
			.filter((request) => request.method === method)
			.map((request) => request.params?.uri);
	return { root, options, requests, uris };
}

async function connectLegacy(slug: string, args: string[] = []) {
	const fixture = legacyFixture(slug, args);
	const connection = new ServerConnection(fixture.options);
	cleanupTasks.push(() => connection.dispose());
	await connection.connect();
	const server: McpResourceServer = {
		server: "fx",
		connection,
		resources: [{ uri: "fixture://resource/one", name: "fixture-resource" }],
		resourceTemplates: [],
	};
	return { ...fixture, connection, server };
}

function fakeBinaryServer(): McpResourceServer {
	return {
		connection: {
			admitRequest: async () => {},
			client: {
				readResource: async () => ({
					contents: [{ blob: "QUFBQQ==", mimeType: "image/png", uri: "fake://bin" }],
				}),
			},
		},
		resources: [{ name: "bin", uri: "fake://bin" }],
		server: "fake",
	} as never;
}

describe("mcp resources", () => {
	it("registers utility tools only with resources present; list+read round-trip", async () => {
		const root = mcpRoot("res-live");
		setConfig(root, { fx: stdioServer(["--tools", "1"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		await awaitMcpTool(pi, "mcp_list_resources");

		expect(pi.getActiveTools()).toContain("mcp_list_resources");
		const list = await registeredTool(pi, "mcp_list_resources").execute(
			"t1",
			{},
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);
		expect(textContent(list)).toContain("@mcp:fx/fixture://resource/one");

		const read = await registeredTool(pi, "mcp_read_resource").execute(
			"t2",
			{ server: "fx", uri: "fixture://resource/one" },
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);
		expect(textContent(read)).toBe("resource body for fixture://resource/one");
	});

	// Model-facing tool contract (audit D-60): templated resources are discoverable through the list tool.
	it("lists a server's resource templates with their uriTemplate", async () => {
		const root = mcpRoot("res-template");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--resource-template", "file:///{path}"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		await awaitMcpTool(pi, "mcp_list_resource_templates");

		const list = await registeredTool(pi, "mcp_list_resource_templates").execute(
			"t1",
			{ server: "fx" },
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);

		expect(textContent(list)).toContain("file:///{path}");
	});

	it("registers no template tool when no server lists templates", async () => {
		const root = mcpRoot("res-no-template");
		setConfig(root, { fx: stdioServer(["--tools", "1"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		await awaitMcpTool(pi, "mcp_list_resources");

		expect(pi.registeredTools).not.toContain("mcp_list_resource_templates");
	});

	it("stays absent when no server lists resources", async () => {
		const root = mcpRoot("res-none");
		setConfig(root, {});
		const pi = capturingPi();
		await attach(root, pi);
		expect(pi.registeredTools).not.toContain("mcp_list_resources");
	});

	it("maps binary contents to a guarded placeholder", async () => {
		const text = await readMcpResourceAsText(fakeBinaryServer(), "fake://bin");
		expect(text).toContain("[binary resource fake://bin (image/png)");
	});

	it("expands known mentions and passes malformed ones through with a notice", async () => {
		const root = mcpRoot("res-mention");
		setConfig(root, { fx: stdioServer(["--tools", "1"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		await awaitMcpTool(pi, "mcp_list_resources");
		const servers = () => getMcpService().getMcpResourceServers();

		const ok = await expandMcpResourceMentions("Use @mcp:fx/fixture://resource/one please", servers);
		expect(ok.changed).toBe(true);
		expect(ok.text).toContain("resource body for fixture://resource/one");
		expect(ok.text).toContain('<mcp-resource server="fx"');

		const bad = await expandMcpResourceMentions("See @mcp:nope/some://uri now", servers);
		expect(bad.changed).toBe(false);
		expect(bad.text).toBe("See @mcp:nope/some://uri now");
		expect(bad.notices).toHaveLength(1);
	});

	// D-46 replaces the old routing of resources/updated into the tools-changed refresh path.
	it("marks an updated read resource in mcp_list_resources without a list refresh or change event", async () => {
		const fx = await connectLegacy("res-updated", ["--emit-resource-updated"]);
		await readMcpResourceAsText(fx.server, "fixture://resource/one");
		await waitForCondition(() => fx.uris("resources/subscribe").length === 1, 10_000);
		const lists = () => fx.requests().filter((request) => request.method.endsWith("/list")).length;
		const before = lists();
		const causes: string[] = [];
		const off = fx.connection.onToolsChanged((event) => {
			causes.push(event.cause);
		});
		// The fixture sends resources/updated for every subscribed URI ahead of the call result.
		await fx.connection.client.callTool({ name: "tool_1" });
		off();
		const [list] = createMcpResourceTools(() => [fx.server]);
		const listed = async () =>
			textContent(await list.execute("l", {}, undefined, undefined, testContext() as ExtensionToolContext));
		expect(await listed()).toContain("@mcp:fx/fixture://resource/one - fixture-resource [updated]");
		expect(causes).toEqual([]);
		expect(lists()).toBe(before);
		await readMcpResourceAsText(fx.server, "fixture://resource/one");
		expect(await listed()).not.toContain("[updated]");
	});

	// D-46 case 2: interest is shown by reading, once per URI.
	it("subscribes once per read resource", async () => {
		const fx = await connectLegacy("res-read-subscribe");
		expect(fx.uris("resources/subscribe")).toEqual([]);
		await readMcpResourceAsText(fx.server, "fixture://resource/one");
		await readMcpResourceAsText(fx.server, "fixture://resource/one");
		await readMcpResourceAsText(fx.server, "fixture://resource/2");
		// stdio keeps request order, so a duplicate for the first URI would land before the second URI's subscribe.
		await waitForCondition(() => fx.uris("resources/subscribe").includes("fixture://resource/2"), 10_000);
		expect(fx.uris("resources/subscribe")).toEqual(["fixture://resource/one", "fixture://resource/2"]);
	});

	// D-46 case 5: the interest set is bounded at 100 URIs, least recently read evicted.
	it("unsubscribes the least recently read URI when the 101st distinct resource is read", async () => {
		const fx = await connectLegacy("res-lru");
		for (let index = 1; index <= 101; index++) await readMcpResourceAsText(fx.server, `fixture://resource/${index}`);
		await waitForCondition(() => fx.uris("resources/unsubscribe").length > 0, 10_000);
		await waitForCondition(() => fx.uris("resources/subscribe").length === 101, 10_000);
		expect(fx.uris("resources/unsubscribe")).toEqual(["fixture://resource/1"]);
	});

	it("re-subscribes the read resources after a reconnect", async () => {
		const fx = await connectLegacy("res-reconnect");
		await readMcpResourceAsText(fx.server, "fixture://resource/one");
		await waitForCondition(() => fx.uris("resources/subscribe").length === 1, 10_000);
		await fx.connection.renew();
		await waitForCondition(() => fx.uris("resources/subscribe").length === 2, 10_000);
		expect(fx.uris("resources/subscribe")).toEqual(["fixture://resource/one", "fixture://resource/one"]);
	});

	it("unsubscribes the interest set when the last session releases the shared connection", async () => {
		const fx = legacyFixture("res-release");
		const shared = new SharedMcpConnection(
			{ ...fx.options, agentDir: fx.root.agentDir, configHash: "release" },
			() => undefined,
		);
		cleanupTasks.push(() => shared.dispose());
		const first = shared.attach(fx.options, {}, "first");
		const second = shared.attach(fx.options, {}, "second");
		await shared.connect();
		await readMcpResourceAsText(
			{ server: "fx", connection: first, resources: [], resourceTemplates: [] },
			"fixture://resource/one",
		);
		await waitForCondition(() => fx.uris("resources/subscribe").length === 1, 10_000);
		await first.dispose();
		await second.client.ping();
		expect(fx.uris("resources/unsubscribe")).toEqual([]);
		await second.dispose();
		await waitForCondition(() => fx.uris("resources/unsubscribe").length === 1, 10_000);
		expect(fx.uris("resources/unsubscribe")).toEqual(["fixture://resource/one"]);
	});

	// D-46: connect must not fan out one resources/subscribe per listed resource.
	it("sends no resources/subscribe at connect even when the server offers subscriptions", async () => {
		const root = mcpRoot("res-no-subscribe");
		const requestLog = join(root.agentDir, "requests.jsonl");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--resources", "500", "--request-log", requestLog]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		expect(await getMcpService().whenAttachSettled(10_000)).toBe("settled");
		const methods = readFileSync(requestLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => (JSON.parse(line) as { method: string }).method);
		expect(methods).toContain("resources/list");
		expect(methods.filter((method) => method === "resources/subscribe")).toEqual([]);
	});
});
