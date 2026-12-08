import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type ToolCall,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { convertJsonSchemaToTypeBox } from "../../src/core/extensions/builtin/mcp/expose/schema-compat.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import {
	attach,
	attachHarnessSession,
	awaitMcpToolRegistration,
	capturingPi,
	expectFileToContain,
	mcpRoot as makeMcpRoot,
	mcpExtensionFor,
	readSchemaFixture,
	registeredTool,
	testContext,
	textContent,
	toolResultTexts,
	withoutMcpUtilityTools,
} from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer } from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
const harnesses: Harness[] = [];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

function mcpRoot(slug: string) {
	return makeMcpRoot(slug, cleanupTasks);
}

describe("MCP catalog + registerTool bridge", () => {
	it("registers a five-tool fixture server as stable mcp_fx_* tools", async () => {
		const root = mcpRoot("five-tools");
		setConfig(root, { fx: stdioServer(["--tools", "5"]) });
		const pi = capturingPi();

		await attach(root, pi);
		await awaitMcpToolRegistration("fx");

		expect(withoutMcpUtilityTools(pi.registeredTools)).toEqual([
			"tool_search",
			"mcp_fx_tool_1",
			"mcp_fx_tool_2",
			"mcp_fx_tool_3",
			"mcp_fx_tool_4",
			"mcp_fx_tool_5",
		]);
		expect(withoutMcpUtilityTools(pi.activeTools)).toEqual([
			"mcp_fx_tool_1",
			"mcp_fx_tool_2",
			"mcp_fx_tool_3",
			"mcp_fx_tool_4",
			"mcp_fx_tool_5",
		]);
	});

	it("runs a model turn through the registered MCP tool and returns fixture payload", async () => {
		const root = mcpRoot("model-call");
		setConfig(root, { fx: stdioServer(["--tools", "5"]) });
		const providerToolNames: string[][] = [];
		const harness = await createHarness({
			extensionFactories: [{ factory: mcpExtensionFor(root.agentDir), path: "<builtin:mcp>" }],
		});
		harnesses.push(harness);
		await attachHarnessSession(harness, "fx");
		harness.setResponses([
			(context) => {
				providerToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage(fauxToolCall("mcp_fx_tool_1", { value: "ok" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("call fixture tool 1");

		expect(providerToolNames[0]).toEqual(
			expect.arrayContaining(["mcp_fx_tool_1", "mcp_fx_tool_2", "mcp_fx_tool_3", "mcp_fx_tool_4", "mcp_fx_tool_5"]),
		);
		expect(await toolResultTexts(harness, "mcp_fx_tool_1")).toEqual(["fixture tool_1 value=ok mode=alpha"]);
	});

	it("surfaces MCP isError as an exact model-visible tool error result", async () => {
		const root = mcpRoot("iserror");
		setConfig(root, { fx: stdioServer(["--tools", "0", "--iserror-tool"]) });
		const harness = await createHarness({
			extensionFactories: [{ factory: mcpExtensionFor(root.agentDir), path: "<builtin:mcp>" }],
		});
		harnesses.push(harness);
		await attachHarnessSession(harness, "fx");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp_fx_iserror_tool", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued after error"),
		]);

		await harness.session.prompt("call error tool");

		expect(await toolResultTexts(harness, "mcp_fx_iserror_tool")).toEqual(["fixture isError result"]);
		const errorEvents = harness
			.eventsOfType("tool_execution_end")
			.filter((event) => event.toolName === "mcp_fx_iserror_tool");
		expect(errorEvents).toEqual([expect.objectContaining({ isError: true })]);
	});

	it("converts a huge MCP input schema without dropping supported keywords", async () => {
		const root = mcpRoot("huge-schema");
		setConfig(root, { fx: stdioServer(["--tools", "0", "--huge-schema-tool"]) });
		const pi = capturingPi();

		await attach(root, pi);
		await awaitMcpToolRegistration("fx");

		const tool = registeredTool(pi, "mcp_fx_huge_schema_tool");
		const expected = convertJsonSchemaToTypeBox(readSchemaFixture("nasty-input.schema.json"));
		expect(expected.warnings).toEqual([]);
		expect(JSON.parse(JSON.stringify(tool.parameters))).toEqual(JSON.parse(JSON.stringify(expected.schema)));
	});

	// D-41: a recursive local $ref keeps the tool's parameters; an external or dangling one keeps the tool out.
	it("registers recursive-ref tools intact and leaves unresolvable-ref tools out with a diagnostic", async () => {
		const root = mcpRoot("ref-tools");
		setConfig(root, { fx: stdioServer(["--tools", "0", "--ref-tools"]) });
		const pi = capturingPi();

		await attach(root, pi);
		await awaitMcpToolRegistration("fx");

		expect(withoutMcpUtilityTools(pi.registeredTools).filter((name) => name.startsWith("mcp_fx_"))).toEqual([
			"mcp_fx_ref_recursive",
		]);
		const tool = registeredTool(pi, "mcp_fx_ref_recursive");
		const call = (args: ToolCall["arguments"]) =>
			validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
		expect(() =>
			call({ node: { value: "root", children: [{ value: "leaf", children: [] }] }, limit: 2 }),
		).not.toThrow();
		expect(() => call({ node: { value: "root", children: [{ value: 7 }] } })).toThrow();
		const snapshot = getMcpService()
			.getServerSnapshots()
			.find((server) => server.name === "fx");
		expect(snapshot?.skippedTools).toEqual(["ref_dangling", "ref_external"]);
		const log = getMcpService().getLogLines("fx", 200);
		for (const name of ["ref_dangling", "ref_external"])
			expect(log.filter((line) => line.includes(name) && line.includes("MCP_SCHEMA_UNRESOLVED_REF"))).toHaveLength(
				1,
			);
	});

	it("routes AbortSignal cancellation to the fixture request", async () => {
		const root = mcpRoot("abort");
		const cancelLog = join(root.agentDir, "cancel-log.txt");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--slow-tool-call", "2000", "--cancel-log", cancelLog]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const tool = registeredTool(pi, "mcp_fx_tool_1");
		const controller = new AbortController();
		let sawProgress = (): void => {};
		const progress = new Promise<void>((resolve) => {
			sawProgress = resolve;
		});

		const running = tool.execute(
			"tc-abort",
			{ value: "abort" },
			controller.signal,
			() => sawProgress(),
			testContext() as ExtensionToolContext,
		);
		await progress;
		controller.abort();

		await expect(running).rejects.toThrow(/abort|cancel/i);
		await expectFileToContain(cancelLog, "cancelled tool_1");
	});

	it("allows two concurrent calls to the same server connection", async () => {
		const root = mcpRoot("concurrent");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--slow-tool-call", "50"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const tool = registeredTool(pi, "mcp_fx_tool_1");

		const [first, second] = await Promise.all([
			tool.execute("tc-1", { value: "first" }, undefined, undefined, testContext() as ExtensionToolContext),
			tool.execute("tc-2", { value: "second" }, undefined, undefined, testContext() as ExtensionToolContext),
		]);

		expect(textContent(first)).toBe("fixture tool_1 value=first mode=alpha");
		expect(textContent(second)).toBe("fixture tool_1 value=second mode=alpha");
	});

	it("keeps non-promoted registered tools out of provider payloads", async () => {
		const root = mcpRoot("active-subset");
		setConfig(root, { fx: stdioServer(["--tools", "5"]) });
		const providerToolNames: string[][] = [];
		const harness = await createHarness({
			extensionFactories: [{ factory: mcpExtensionFor(root.agentDir, ["mcp_fx_tool_1"]), path: "<builtin:mcp>" }],
		});
		harnesses.push(harness);
		await attachHarnessSession(harness, "fx");
		// Registration resets the active set to the exposure default; re-apply the
		// restricted subset deterministically after the raced refresh landed.
		harness.session.setActiveToolsByName(["mcp_fx_tool_1"]);
		harness.setResponses([
			(context) => {
				providerToolNames.push(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("only promoted tool should be exposed");

		expect(harness.session.getAllTools().map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["mcp_fx_tool_1", "mcp_fx_tool_2", "mcp_fx_tool_5"]),
		);
		expect(providerToolNames).toEqual([["mcp_fx_tool_1"]]);
	});
});
