import { afterEach, describe, expect, it } from "vitest";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";

afterEach(cleanupMrtrConnections);

// MCP conformance D-24: serverInfo in a discover result is a SHOULD, so a modern server that omits it connects, and
// senpi never presents its own config name as the server's self-reported identity.
describe.each(["http", "stdio"] as const)("modern %s discovery without serverInfo", (era) => {
	it("connects, lists tools and reports no server identity", async () => {
		const { physical, script } = await connect([], era === "stdio" ? "stdio" : false, true, undefined, {
			setup: (fixture) => {
				fixture.anonymous = true;
			},
			stdioFlags: ["--anonymous"],
		});
		expect((await physical.listTools()).tools.map(({ name }) => name)).toEqual(["fixture"]);
		expect(physical.getServerVersion()).toEqual({ name: "", version: "" });
		if (era === "http") expect(script.methodLog).not.toContain("initialize");
	});
});
