/**
 * A root `.mcp.json` asks for a trust decision only when it would be loaded: when the user's MCP settings import
 * Claude configs. The check runs at every open, so turning the import on after an open that needed no decision asks at
 * the next open.
 */
import { describe, expect, it } from "vitest";
import { loadMcpConfig } from "../../../src/core/extensions/builtin/mcp/config.ts";
import {
	addRootMcpJson,
	answeringTrustContext,
	cleanUpAfterEach,
	emptyRepo,
	enableClaudeImport,
	openSession,
} from "./project-trust-scope-support.ts";

cleanUpAfterEach();

describe("a root .mcp.json asks for a decision only when the Claude import would load it", () => {
	it("does not ask while the import is off", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		const { context, prompts } = answeringTrustContext(folder.cwd, "decline");
		const session = await openSession(folder, { trustContext: context });
		expect({ prompts: prompts.length, basis: session.settingsManager.getProjectTrustBasis() }).toEqual({
			prompts: 0,
			basis: "vacuous",
		});
	});

	it("asks while the import is on, and a declined folder loads none of its servers", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		enableClaudeImport(folder);
		const { context, prompts } = answeringTrustContext(folder.cwd, "decline");
		const session = await openSession(folder, { trustContext: context });
		const trusted = session.settingsManager.isProjectTrusted();
		const rooted = loadMcpConfig({ cwd: folder.cwd, agentDir: folder.agentDir, projectTrusted: trusted }).servers
			.rooted;
		expect({ prompts: prompts.length, trusted, rooted: rooted?.state }).toEqual({
			prompts: 1,
			trusted: false,
			rooted: "untrusted",
		});
	});

	it("asks at the next open once the import is turned on after an open that needed no decision", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		const first = answeringTrustContext(folder.cwd, "decline");
		await openSession(folder, { trustContext: first.context });
		enableClaudeImport(folder);
		const second = answeringTrustContext(folder.cwd, "decline");
		const session = await openSession(folder, { trustContext: second.context });
		expect({
			firstPrompts: first.prompts.length,
			secondPrompts: second.prompts.length,
			trusted: session.settingsManager.isProjectTrusted(),
		}).toEqual({ firstPrompts: 0, secondPrompts: 1, trusted: false });
	});
});
