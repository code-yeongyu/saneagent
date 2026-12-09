/**
 * senpi#3499 item 2: the credential notice wiring from `main.ts` (`interactiveAuthNotices`) into `InteractiveMode`,
 * proven on the real TUI. The CLI starts twice on a real terminal (script(1)) against one temp agent dir holding a
 * mixed pool; the first start renders the notice exactly once and the second renders none. Frames are read through
 * the xterm-headless harness (`scripts/qa/xterm-render.mjs`), never as raw escape strings. All keys are dummies.
 */
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertWorkspaceBuildPrerequisite } from "../../support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const cliPath = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));
const renderHarness = fileURLToPath(new URL("../../../../../scripts/qa/xterm-render.mjs", import.meta.url));
const COLS = 160;
const ROWS = 60;
const NOTICE = "an API key saved earlier";
// An unreadable models.json is reported in the same synchronous pass of `InteractiveMode.run` as the credential
// notices, so the frame that shows it is the frame that would show them: the signal that startup warnings are painted.
const PAINTED = "models.json error";
const expires = 4_102_444_800_000;
const mixedPool = {
	openrouter: {
		type: "oauth",
		access: "dummy-access",
		refresh: "dummy-refresh",
		expires,
		accounts: [
			{ name: "default", source: "login", access: "dummy-access", refresh: "dummy-refresh", expires },
			{ name: "login-2", source: "login", key: "sk-dummy-material-3499" },
		],
	},
};

type Grid = { cells: { glyph: string }[][] };

const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
	for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Starts the real CLI on a real terminal, returns everything it drew up to the startup-warnings frame, then quits. */
async function launchTui(root: string): Promise<string> {
	const start = `stty cols ${COLS} rows ${ROWS}; exec node ${shellQuote(cliPath)}`;
	const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", start] : ["-qfec", start, "/dev/null"];
	const child = spawn("script", args, {
		cwd: join(root, "project"),
		env: {
			PATH: process.env.PATH,
			HOME: join(root, "home"),
			TMPDIR: tmpdir(),
			TERM: "xterm-256color",
			PI_OFFLINE: "1",
			SENPI_CODING_AGENT_DIR: join(root, "agent"),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	children.push(child);
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	let raw = "";
	const painted = new Promise<string>((resolve, reject) => {
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			raw += chunk;
			if (raw.includes(PAINTED)) resolve(raw);
		});
		void exited.then(() => reject(new Error(`the TUI exited before painting its startup warnings:\n${raw}`)));
	});
	const frame = await painted;
	child.stdin.write("/quit\r");
	expect(await exited).toBe(0);
	return frame;
}

async function screenRows(root: string, raw: string, name: string): Promise<string[]> {
	const capture = join(root, `${name}.ans`);
	const gridPath = join(root, `${name}.json`);
	writeFileSync(capture, raw);
	await promisify(execFile)(process.execPath, [
		renderHarness,
		"render",
		capture,
		"--cols",
		String(COLS),
		"--rows",
		String(ROWS),
		"--out-json",
		gridPath,
	]);
	const grid = JSON.parse(readFileSync(gridPath, "utf8")) as Grid;
	return grid.cells.map((row) => row.map((cell) => cell.glyph).join(""));
}

// The two starts share one agent dir and run in order: the second start reads what the first one recorded.
describe.skipIf(process.platform === "win32")(
	"the real TUI shows a credential notice once per change (senpi#3499)",
	() => {
		let root: string;

		beforeAll(() => {
			root = mkdtempSync(join(tmpdir(), "senpi-3499-tui-"));
			for (const dir of ["agent", "home", "project"]) mkdirSync(join(root, dir));
			writeFileSync(join(root, "agent", "auth.json"), JSON.stringify(mixedPool));
			writeFileSync(join(root, "agent", "models.json"), "{ not json");
		});
		afterAll(() => rmSync(root, { recursive: true, force: true }));

		it("renders the notice exactly once on the first start", async () => {
			const first = await screenRows(root, await launchTui(root), "first");
			expect(first.some((row) => row.includes(PAINTED))).toBe(true);
			expect(first.filter((row) => row.includes(NOTICE))).toHaveLength(1);
			expect(readFileSync(join(root, "agent", "auth-notices-seen.json"), "utf8")).not.toContain(
				"sk-dummy-material-3499",
			);
		});

		it("renders no notice on the second start", async () => {
			const second = await screenRows(root, await launchTui(root), "second");
			expect(second.some((row) => row.includes(PAINTED))).toBe(true);
			expect(second.filter((row) => row.includes(NOTICE))).toHaveLength(0);
		});
	},
);
