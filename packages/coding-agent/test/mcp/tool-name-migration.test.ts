// D-42: names over 64 characters were cut with a literal "..." that the Anthropic and OpenAI APIs reject. The
// rename keeps what was recorded under the old name working: history promotions, a renamed-call answer and
// stored "Always" grants (migration contract; old sessions and approval stores are never rewritten).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { evaluate } from "../../src/core/extensions/builtin/permission-system/evaluate.ts";
import { appendApproved, loadApproved } from "../../src/core/extensions/builtin/permission-system/storage.ts";
import {
	deriveMcpRegistrationId,
	emitActivationMarker,
} from "../../src/core/extensions/builtin/tool-search/engine/marker.ts";
import { attach, awaitMcpToolRegistration, capturingPi, mcpRoot as makeMcpRoot } from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer, type TestRoot } from "./fixtures/service-lifecycle.ts";

const SERVER = "a-very-long-mcp-server-name-that-pushes-its-tools-past-the-limit";
// The name the pre-D-42 algorithm gave SERVER/tool_2 (middle-ellipsized to 64 characters).
const LEGACY_NAME = "mcp_a-very-long-mcp-server-name...ts-tools-past-the-limit_tool_2";

const cleanupTasks: Array<() => Promise<void>> = [];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

function historyActivating(name: string): unknown[] {
	const marker = emitActivationMarker([{ name, registrationId: deriveMcpRegistrationId(SERVER, "tool_2") }]);
	return [
		{ role: "user", content: "find me a tool" },
		{ role: "toolResult", toolName: "tool_search", content: [{ type: "text", text: `Found tools.\n\n${marker}` }] },
	];
}

async function attachLongServer(slug: string): Promise<{
	root: TestRoot;
	pi: ReturnType<typeof capturingPi>;
	hints: Map<string, string>;
	current: string;
}> {
	const root = makeMcpRoot(slug, cleanupTasks);
	setConfig(root, { [SERVER]: { ...stdioServer(["--tools", "3"]), exposure: "search" } });
	const hints = new Map<string, string>();
	const pi = Object.assign(capturingPi(), {
		registerRemovedToolHint: (name: string, hint: string) => hints.set(name, hint),
	});
	await attach(root, pi);
	await awaitMcpToolRegistration(SERVER);
	const current = [...pi.toolDefinitions.values()].find((tool) => tool.label === `${SERVER}/tool_2`)?.name ?? "";
	return { root, pi, hints, current };
}

describe("mcp tool name migration (D-42)", () => {
	it("rehydrates a history promotion of the legacy name as the current name and answers a legacy call", async () => {
		const { pi, hints, current } = await attachLongServer("rename-history");

		expect(current).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		expect(current).not.toBe(LEGACY_NAME);
		expect(pi.getActiveTools()).not.toContain(current);

		const restored = getMcpService().maybeRehydrateFromHistory(historyActivating(LEGACY_NAME));

		expect(restored).toContain(current);
		expect(pi.getActiveTools()).toContain(current);
		expect(pi.getActiveTools()).not.toContain(LEGACY_NAME);
		expect(hints.get(LEGACY_NAME)).toContain(current);
	});

	it("applies a stored exact-name grant for the legacy name to the current name", async () => {
		const { root, current } = await attachLongServer("rename-grant");
		appendApproved(root.agentDir, root.cwd, [{ permission: LEGACY_NAME, pattern: "*", action: "allow" }]);

		const approved = loadApproved(root.agentDir, root.cwd);

		expect(current).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		expect(evaluate(current, "*", [{ permission: "*", pattern: "*", action: "ask" }], approved).action).toBe("allow");
	});
});
