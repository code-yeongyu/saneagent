import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EraHarness, readRequestLog } from "./fixtures/era-connection.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";

// D-37: initialize and every modern request carry the application's name and the package version.
const harness = new EraHarness();
afterEach(() => harness.cleanup());

const packageVersion = (
	JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

function expectIdentity(clientInfo: unknown): void {
	expect(clientInfo).toMatchObject({ version: packageVersion });
	expect((clientInfo as { name?: unknown }).name).not.toBe("senpi-mcp-client");
}

describe("MCP client identity (D-37)", () => {
	it("legacy initialize reports the package version", async () => {
		const root = await harness.root("legacy");
		const log = join(root, "requests.jsonl");
		await harness.stdio("legacy", root, ["--request-log", log]).connect();

		const initialize = (await readRequestLog(log)).find((line) => line.method === "initialize");
		expectIdentity(initialize?.clientInfo);
	});

	it("modern server/discover and tools/call report the package version", async () => {
		const root = await harness.root("modern");
		const script = new MrtrScript([]);
		const seen = new Map<string, unknown>();
		script.onRequest = async (request) => {
			const meta = request.params?._meta as Record<string, unknown> | undefined;
			seen.set(request.method, meta?.["io.modelcontextprotocol/clientInfo"]);
		};
		const server = await startMrtrServer(script);
		harness.track(server.close);
		const client = await harness.connection("modern", root, { type: "http", url: server.url }).connect();

		await client.callTool({ name: "fixture", arguments: {} });

		expectIdentity(seen.get("server/discover"));
		expectIdentity(seen.get("tools/call"));
	});
});
