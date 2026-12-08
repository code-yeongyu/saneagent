import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	attach,
	awaitMcpToolRegistration,
	capturingPi,
	mcpRoot,
	registeredTool,
	testContext,
	textContent,
} from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer, waitForCondition } from "./fixtures/service-lifecycle.ts";
import { whenFile } from "./fixtures/virtual-clock.ts";

// D-33 (MCP conformance): the legacy pre-call probe must never tear down a connection that is busy or merely
// slow to answer a ping. Ping is optional client behaviour (2025-11-25); the client clock is virtual.

const cleanupTasks: Array<() => Promise<void>> = [];
const VIRTUAL_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = { toFake: ["Date", "setTimeout", "clearTimeout"] };

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	vi.useRealTimers();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

function readNumberFile(path: string): number {
	return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

type FixtureFiles = { pid: string; gate: string; calls: string; pings: string };

async function attachFixture(slug: string, args: (files: FixtureFiles) => string[] = () => []) {
	const root = mcpRoot(slug, cleanupTasks);
	const files = {
		pid: join(root.agentDir, "fixture.pid"),
		gate: join(root.agentDir, "tool-call.gate"),
		calls: join(root.agentDir, "calls.txt"),
		pings: join(root.agentDir, "pings.txt"),
	};
	setConfig(root, {
		fx: stdioServer([
			"--tools",
			"1",
			"--pid-file",
			files.pid,
			"--call-counter-file",
			files.calls,
			"--ping-counter-file",
			files.pings,
			...args(files),
		]),
	});
	const pi = capturingPi();
	await attach(root, pi);
	await awaitMcpToolRegistration("fx");
	const connection = getMcpService().getConnection("fx");
	if (connection === undefined) throw new Error("missing fx connection");
	const states: string[] = [];
	connection.onStateChange(({ state }) => {
		states.push(state);
	});
	const tool = registeredTool(pi, "mcp_fx_tool_1");
	const call = (value: string) =>
		tool.execute(`tc-${value}`, { value }, undefined, undefined, testContext() as ExtensionToolContext);
	return { files, states, call };
}

describe("legacy pre-call probe on a busy or slow server (D-33)", () => {
	it("keeps a long call on a serial server alive when a second call arrives after the ping window", async () => {
		const fixture = await attachFixture("serial-busy", (files) => ["--serial", "--tool-call-gate", files.gate]);
		const first = fixture.call("long");
		await waitForCondition(() => existsSync(`${fixture.files.gate}.requests`), 10_000);
		const pid = readNumberFile(fixture.files.pid);
		const pingsBefore = readNumberFile(fixture.files.pings);
		vi.useFakeTimers(VIRTUAL_TIMERS);
		vi.setSystemTime(Date.now() + 31_000);
		const second = fixture.call("later");
		// Long enough for an unanswered probe to time out (2 s), whatever the busy server does meanwhile.
		for (let step = 0; step < 30; step++) {
			await vi.advanceTimersByTimeAsync(100);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		vi.useRealTimers();
		writeFileSync(fixture.files.gate, "open\n");

		expect(textContent(await first)).toBe("fixture tool_1 value=long mode=alpha");
		expect(textContent(await second)).toBe("fixture tool_1 value=later mode=alpha");
		expect(readNumberFile(fixture.files.pid)).toBe(pid);
		expect(readNumberFile(fixture.files.calls)).toBe(2);
		expect(readNumberFile(fixture.files.pings)).toBe(pingsBefore);
		expect(fixture.states).toEqual([]);
	});

	it("sends the call when an idle server leaves the probe unanswered", async () => {
		const fixture = await attachFixture("drop-ping", () => ["--drop-ping"]);
		const pid = readNumberFile(fixture.files.pid);
		const pingsBefore = readNumberFile(fixture.files.pings);
		vi.useFakeTimers(VIRTUAL_TIMERS);
		vi.setSystemTime(Date.now() + 31_000);
		const call = fixture.call("after-silence");
		// Virtual time moves only for the probe: once the server holds the ping, exactly its 2 s timeout passes.
		await whenFile(fixture.files.pings, (text) => Number(text.trim()) > pingsBefore);
		await vi.advanceTimersByTimeAsync(2_000);
		vi.useRealTimers();

		expect(textContent(await call)).toBe("fixture tool_1 value=after-silence mode=alpha");
		expect(readNumberFile(fixture.files.pid)).toBe(pid);
		expect(readNumberFile(fixture.files.calls)).toBe(1);
		expect(fixture.states).toEqual([]);
	});
});
