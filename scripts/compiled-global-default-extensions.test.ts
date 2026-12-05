import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { on } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

// senpi#7782: a compiled engine has no on-disk builtin module, and it loaded none of the global default extensions.
// The `diff` and `files` defaults register the `/diff` and `/files` commands, so the engine's command list shows them.
const repo = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "senpi-compiled-defaults-"));
const platform = `${process.platform}-${process.arch === "x64" ? "x64" : "arm64"}`;
const release = join(scratch, "release");
const relocated = join(scratch, "relocated");
const binary = join(relocated, "pi");
const GLOBAL_DEFAULTS = ["diff", "files", "prompt-url-widget", "tps"];
const responseSchema = z.object({
	id: z.string().optional(),
	type: z.string(),
	success: z.boolean().optional(),
	data: z.object({ commands: z.array(z.object({ name: z.string() }).passthrough()) }).partial().optional(),
});

async function engineCommands(agentDir: string): Promise<{ names: string[] | undefined; stderr: string }> {
	mkdirSync(join(agentDir, "home"));
	const child = spawn(binary, ["--mode", "rpc", "--no-session"], {
		cwd: agentDir,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH,
			HOME: join(agentDir, "home"),
			TMPDIR: scratch,
			SENPI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
		},
	});
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(-16000);
	});
	const lines = createInterface({ input: child.stdout });
	try {
		child.stdin.write(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
		for await (const args of on(lines, "line", { signal: AbortSignal.timeout(60_000) })) {
			const parsed = responseSchema.safeParse(JSON.parse(z.string().parse(args[0])));
			if (!parsed.success || parsed.data.id !== "commands") continue;
			if (parsed.data.success !== true) return { names: undefined, stderr };
			return { names: parsed.data.data?.commands?.map((command) => command.name), stderr };
		}
		return { names: undefined, stderr };
	} finally {
		child.kill();
	}
}

let agentDir: string;
let commands: Awaited<ReturnType<typeof engineCommands>>;

beforeAll(async () => {
	const build = spawnSync(
		"bash",
		["scripts/build-binaries.sh", "--skip-install", "--skip-build", "--platform", platform, "--out", release],
		{ cwd: repo, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
	);
	expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
	renameSync(join(release, platform), relocated);
	agentDir = mkdtempSync(join(scratch, "agent-"));
	commands = await engineCommands(agentDir);
}, 400_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("a compiled engine seeds and loads every global default extension", () => {
	expect(commands.names, commands.stderr).toEqual(expect.arrayContaining(["diff", "files"]));
	for (const id of GLOBAL_DEFAULTS) expect(existsSync(join(agentDir, "extensions", `${id}.js`))).toBe(true);
});
