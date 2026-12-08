import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitRequestLog, EraHarness, readRequestLog } from "./fixtures/era-connection.ts";
import { spawnHttpFixture } from "./fixtures/spawn-fixture.ts";

// D-35: probe-first stays the default; `protocol` pins the revision and a silent legacy child is restarted once.
const harness = new EraHarness();
afterEach(async () => {
	vi.useRealTimers();
	await harness.cleanup();
});

const methods = async (file: string) => (await readRequestLog(file)).map((line) => line.method);
/** Bounds a step by a real 10 s deadline so a missing recovery fails as an assertion, not a hung test. */
function withinDeadline<T>(promise: Promise<T>, step: string): Promise<T> {
	const deadline = AbortSignal.timeout(10_000);
	return Promise.race([
		promise,
		new Promise<never>((_, reject) =>
			deadline.addEventListener("abort", () => reject(new Error(`${step} did not finish`)), { once: true }),
		),
	]);
}
const spawnCount = async (file: string) => Number((await readFile(file, "utf8")).trim());

describe("MCP protocol setting and era fallback (D-35)", () => {
	it("restarts a legacy stdio server that goes silent after the probe and initializes it without a probe", async () => {
		const root = await harness.root("mute");
		const log = join(root, "requests.jsonl");
		const spawns = join(root, "spawns.txt");
		const connection = harness.stdio("mute", root, [
			"--mute-after-unknown-request",
			"--request-log",
			log,
			"--spawn-counter-file",
			spawns,
		]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

		const connected = connection.connect();
		await awaitRequestLog(log, (lines) => lines.some((line) => line.method === "server/discover"));
		// The probe window (2 s at the default 15 s connect timeout) closes: the same child gets initialize.
		await vi.advanceTimersByTimeAsync(2_000);
		await awaitRequestLog(log, (lines) => lines.some((line) => line.method === "initialize"));
		// initialize stays unanswered for min(5 s, half the remaining budget): the child is restarted once.
		await vi.advanceTimersByTimeAsync(5_000);
		vi.useRealTimers();
		const client = await withinDeadline(connected, "connect after the silent-child restart");
		await client.listTools({}, { timeout: 5_000 });

		expect(await spawnCount(spawns)).toBe(2);
		const seen = await methods(log);
		expect(seen.slice(0, 3)).toEqual(["server/discover", "initialize", "initialize"]);
		expect(seen.filter((method) => method === "server/discover")).toHaveLength(1);
	});

	it("protocol legacy never sends server/discover over stdio or HTTP", async () => {
		const root = await harness.root("legacy");
		const stdioLog = join(root, "stdio.jsonl");
		const httpLog = join(root, "http.jsonl");
		const http = await spawnHttpFixture(["--request-log", httpLog]);
		harness.track(http.cleanup);
		const stdio = harness.stdio("legacy-stdio", root, ["--request-log", stdioLog], { protocol: "legacy" });
		const remote = harness.connection("legacy-http", root, { type: "http", url: http.url, protocol: "legacy" });

		await stdio.connect();
		await remote.connect();

		expect(await methods(stdioLog)).not.toContain("server/discover");
		expect(await methods(httpLog)).not.toContain("server/discover");
		expect(await methods(stdioLog)).toContain("initialize");
	});

	it('protocol "2026-07-28" refuses a legacy server without sending initialize', async () => {
		const root = await harness.root("modern-only");
		const log = join(root, "requests.jsonl");
		const connection = harness.stdio("modern-only", root, ["--request-log", log], { protocol: "2026-07-28" });

		await expect(connection.connect()).rejects.toThrow(/2026-07-28/);

		expect(await methods(log)).toEqual(["server/discover"]);
		expect(connection.state).toBe("degraded");
	});

	it("starts a healthy legacy stdio server exactly once under auto", async () => {
		const root = await harness.root("healthy");
		const spawns = join(root, "spawns.txt");
		const connection = harness.stdio("healthy", root, ["--spawn-counter-file", spawns]);

		await connection.connect();

		expect(await spawnCount(spawns)).toBe(1);
	});
});
