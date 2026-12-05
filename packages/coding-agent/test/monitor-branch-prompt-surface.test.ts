import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildTerminalPromptSection } from "../src/core/extensions/builtin/terminal/prompt.ts";
import type { TerminalToolContext } from "../src/core/extensions/builtin/terminal/tools/context.ts";
import { createMonitorTool, monitorSchema } from "../src/core/extensions/builtin/terminal/tools/monitor.ts";

/**
 * `monitor` accepts `command` XOR `path` XOR `target`, enforced at runtime in `execute` because the
 * schema is a flat object with no root union. The schema therefore must not force any branch's
 * property, and the rpc branch's call shape must stay reachable from the tool surface and the
 * shipped doc (senpi#3226).
 */

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CODING_AGENT_ROOT = join(REPO_ROOT, "packages", "coding-agent");

function stubTerminalCtx(): TerminalToolContext {
	return {
		manager: { get: () => undefined },
		cwd: process.cwd(),
		defaultCols: 120,
		defaultRows: 40,
		getEnv: () => process.env,
	} as unknown as TerminalToolContext;
}

function monitorToolSurface(): string {
	const tool = createMonitorTool(stubTerminalCtx());
	return [tool.description, tool.promptSnippet ?? "", buildTerminalPromptSection({ evalOnly: false })].join("\n");
}

describe("monitor create branches", () => {
	it("the tool surface and the shipped doc show the rpc branch's call shape (senpi#3226)", () => {
		const rpcShape = /monitor\(\{[^}]*type: "rpc"[^}]*\btarget\b[^}]*\}\)/;
		expect(monitorToolSurface()).toMatch(rpcShape);
		expect(readFileSync(join(CODING_AGENT_ROOT, "docs", "terminal-tools.md"), "utf8")).toMatch(rpcShape);
	});

	it("keeps every create-branch property optional so neither branch is schema-forced", () => {
		const required = (monitorSchema as { required?: readonly string[] }).required ?? [];
		expect(required).toEqual([]);
	});
});
