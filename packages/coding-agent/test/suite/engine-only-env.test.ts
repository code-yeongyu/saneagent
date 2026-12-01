// An embedding app hands the engine names only the engine (its extensions) may use, listed in SENPI_ENGINE_ONLY_ENV,
// for example a socket whose peers are admitted by pid. No child the agent can reach (the bash tool, the PTY bash
// tool, a user `!` command) may inherit them or the list itself; the engine's own process.env keeps both. The list
// is read once when the engine loads, so this file sets it before any import.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { engineOnlyEnvNames, withoutEngineOnlyEnv } from "../../src/core/engine-only-env.ts";
import { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import { createPtyBashTool } from "../../src/core/extensions/builtin/terminal/tools/bash.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { getShellEnv, getUserShellEnv } from "../../src/utils/shell.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

const SECRET = vi.hoisted(() => {
	const value = "/synthetic/engine-only.sock";
	process.env.SENPI_ENGINE_ONLY_ENV = " X_SECRET_SOCKET ,not-a-name,9STARTS_WITH_DIGIT,,";
	process.env.X_SECRET_SOCKET = value;
	process.env["not-a-name"] = "kept";
	process.env.ENGINE_ONLY_KEEP = "keep";
	return value;
});

const posix = process.platform !== "win32";
const PROBE = `for n in X_SECRET_SOCKET SENPI_ENGINE_ONLY_ENV ENGINE_ONLY_KEEP; do printf '%s=%s;' "$n" "$(printenv "$n" || echo unset)"; done;`;
const WITHHELD = "X_SECRET_SOCKET=unset;SENPI_ENGINE_ONLY_ENV=unset;ENGINE_ONLY_KEEP=keep;";

const harnesses: Harness[] = [];
const managers: TerminalManager[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) {
		await emitSessionShutdownEvent(harness.getExtensionRunner(), { type: "session_shutdown", reason: "quit" });
		harness.cleanup();
	}
	for (const manager of managers.splice(0)) await manager.teardown();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
afterAll(() => {
	for (const name of ["SENPI_ENGINE_ONLY_ENV", "X_SECRET_SOCKET", "not-a-name", "ENGINE_ONLY_KEEP"])
		delete process.env[name];
});

describe("engine-only environment names: parsing", () => {
	it("keeps trimmed valid names, ignores invalid and empty entries, and always lists the list variable", () => {
		const names = engineOnlyEnvNames({ SENPI_ENGINE_ONLY_ENV: " A_SOCKET , bad-name,9X,,_b2 " });

		expect(names).toEqual(expect.arrayContaining(["A_SOCKET", "_b2", "SENPI_ENGINE_ONLY_ENV"]));
		expect(names).not.toContain("bad-name");
		expect(names).not.toContain("9X");
	});

	it("without the list variable, withholds nothing a child would otherwise see", () => {
		const env = { PATH: "/bin", HOME: "/home/someone" };

		const child = withoutEngineOnlyEnv(env, engineOnlyEnvNames(env), "linux");

		expect(Object.entries(child).filter(([, value]) => value !== undefined)).toEqual(Object.entries(env));
	});

	it("matches names case-insensitively on win32 only", () => {
		const env = { x_secret_socket: "v" };

		expect(withoutEngineOnlyEnv(env, ["X_SECRET_SOCKET"], "win32").x_secret_socket).toBeUndefined();
		expect(withoutEngineOnlyEnv(env, ["X_SECRET_SOCKET"], "linux").x_secret_socket).toBe("v");
	});
});

describe.runIf(posix)("engine-only environment names never reach agent-reachable children", () => {
	it("the bash tool's command cannot read them", async () => {
		const harness = await createHarness({
			extensionFactories: [(pi) => pi.registerTool({ ...createBashTool(process.cwd()), name: "agent_bash" })],
		});
		harnesses.push(harness);

		const result = await harness.session.executeTool("agent_bash", { command: PROBE });

		expect(getMessageText(result)).toBe(WITHHELD);
	});

	it("the PTY bash tool's command cannot read them", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-engine-only-pty-"));
		directories.push(cwd);
		const manager = new TerminalManager();
		managers.push(manager);
		const tool = createPtyBashTool({ manager, cwd, defaultCols: 200, defaultRows: 24, getEnv: () => getShellEnv() });

		const result = await tool.execute("engine-only", { command: PROBE }, undefined, undefined, undefined);

		const text = result.content.map((block) => block.text).join("\n");
		expect(text).toContain(WITHHELD);
		expect(text).not.toContain(SECRET);
	});

	it("a user `!` command cannot read them, and invalid list entries stay visible", () => {
		const env = getUserShellEnv();
		const shell = spawnSync("sh", ["-c", PROBE], { env, encoding: "utf8" });
		// dash drops names that are not identifiers, so a node child reads the invalid entry.
		const node = spawnSync(process.execPath, ["-e", 'process.stdout.write(process.env["not-a-name"] ?? "unset")'], {
			env,
			encoding: "utf8",
		});

		expect(shell.stdout).toBe(WITHHELD);
		expect(node.stdout).toBe("kept");
	});

	it("an extension still reads them from the engine's process.env at session_start", async () => {
		const seen: (string | undefined)[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						seen.push(process.env.X_SECRET_SOCKET, process.env.SENPI_ENGINE_ONLY_ENV);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.bindExtensions({ uiContext: createTestUiContext() });

		expect(seen).toEqual([SECRET, " X_SECRET_SOCKET ,not-a-name,9STARTS_WITH_DIGIT,,"]);
	});
});
