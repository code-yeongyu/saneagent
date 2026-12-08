import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realHostWarmUp } from "./rpc-release-host-support.ts";

const testRoot = fileURLToPath(new URL("..", import.meta.url));
const buildsRealHost = (source: string): boolean =>
	/new (?:RpcSessionRegistry|SessionCommandRouter)\(/.test(source) &&
	/\bcreateAgentSession(?:Services|FromServices|Runtime)?\(/.test(source);
const importsHostSupport = (source: string): boolean =>
	/^import (?!type\b)[^;]*["'](?:\.\.?\/)+(?:suite\/)?rpc-release-host-support\.ts["'];?$/m.test(source);

describe("a suite that builds a real host pays the engine's cold start before its first test (senpi#6512)", () => {
	it("the shared host support has warmed a real host before this file's first test", () => {
		expect(realHostWarmUp.done).toBe(true);
	});

	it("every test file that builds real sessions behind a real registry or router imports the shared host support", () => {
		const files = readdirSync(testRoot, { recursive: true, encoding: "utf8" }).filter(
			(file) => file.endsWith(".ts") && !file.endsWith("rpc-release-host-support.ts"),
		);
		const missing = files.filter((file) => {
			const source = readFileSync(`${testRoot}${file}`, "utf8");
			return buildsRealHost(source) && !importsHostSupport(source);
		});
		expect(missing).toEqual([]);
	});
});
