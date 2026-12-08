// senpi#4990 follow-up: a settings warning whose stack goes to the debug log stays a warning when that log cannot be
// written (a directory in its place, a full disk); the package and config commands go on to show their result.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderEngineDiagnostics } from "../../../src/cli/engine-diagnostics-render.ts";
import { getDebugLogPath } from "../../../src/config.ts";
import type { EngineDiagnostic } from "../../../src/engine/result.ts";

const WARNING: EngineDiagnostic = {
	kind: "settings",
	context: "package install",
	scope: "project",
	message: "Could not parse settings.json",
	stack: "SyntaxError: Unexpected token\n    at JSON.parse (<anonymous>)",
};

let agentDir: string;
let printed: string[];

beforeEach(() => {
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "senpi-4990-log-"));
	vi.stubEnv("SENPI_CODING_AGENT_DIR", agentDir);
	printed = [];
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

it("keeps a settings warning non-fatal when the debug log is a directory, and points at no log it could not write", () => {
	// given: the debug log path is taken by a directory, so the append fails with EISDIR
	fs.mkdirSync(getDebugLogPath());

	// when / then: the warning is printed and the renderer returns
	expect(() => renderEngineDiagnostics([WARNING])).not.toThrow();
	expect(printed.some((line) => line.includes("Could not parse settings.json"))).toBe(true);
	expect(printed.some((line) => line.includes("Details:"))).toBe(false);
	expect(printed.some((line) => line.includes("SyntaxError"))).toBe(false);
});

it("records the stack in the debug log and points at it when the log is writable", () => {
	renderEngineDiagnostics([WARNING]);

	expect(fs.readFileSync(getDebugLogPath(), "utf8")).toContain("SyntaxError: Unexpected token");
	expect(printed.some((line) => line.includes("Details:"))).toBe(true);
});
