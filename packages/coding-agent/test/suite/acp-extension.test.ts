import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { loadAcpConfig } from "../../src/core/extensions/builtin/acp/config.ts";
import { AcpClient, AcpError, allowFirstPolicy, rejectPolicy } from "../../src/core/extensions/builtin/acp/protocol.ts";
import { resolveServer, runAcpTask } from "../../src/core/extensions/builtin/acp/runner.ts";

const FIXTURE = join(import.meta.dirname, "../fixtures/fake-acp-agent.mjs");

function fixtureCommand(): string[] {
	return [process.execPath, FIXTURE];
}

function fixtureEnv(mode: string): NodeJS.ProcessEnv {
	return { ...process.env, FAKE_ACP_MODE: mode };
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "acp-test-"));
}

function writeConfig(dir: string, config: unknown): void {
	writeFileSync(join(dir, "acp.json"), JSON.stringify(config));
}

function writeProjectConfig(projectDir: string, config: unknown): void {
	mkdirSync(join(projectDir, ".senpi"), { recursive: true });
	writeFileSync(join(projectDir, ".senpi", "acp.json"), JSON.stringify(config));
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const pidFiles: string[] = [];

function newPidFile(): string {
	const file = join(tempDir(), "pid");
	pidFiles.push(file);
	return file;
}

function readPid(pidFile: string): number {
	return Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
}

afterEach(() => {
	for (const file of pidFiles.splice(0)) {
		try {
			const pid = readPid(file);
			if (processAlive(pid)) process.kill(pid, "SIGKILL");
		} catch {
			// Cleanup only: a missing pid file means the fixture already exited.
		}
	}
});

describe("ACP protocol client", () => {
	test("collects message chunks, usage, and stopReason from a real child", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("garbage") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "hello-agent", 5_000);
			expect(outcome.content).toBe("FAKE-ACP-OK hello-agent");
			expect(outcome.stopReason).toBe("end_turn");
			expect(outcome.usage).toEqual({ promptTokens: 11, completionTokens: 4, totalTokens: 15 });
		} finally {
			await client.stop();
		}
	});

	test("auto-approve answers the agent permission request and the turn continues", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("permission"),
			permissionPolicy: allowFirstPolicy,
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			expect(outcome.content).toBe("PERM:selected:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("reject policy refuses the permission request and the turn continues", async () => {
		const client = new AcpClient({
			command: fixtureCommand(),
			env: fixtureEnv("permission"),
			permissionPolicy: rejectPolicy,
		});
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "needs-permission", 5_000);
			expect(outcome.content).toBe("PERM:rejected:FAKE-ACP-OK needs-permission");
		} finally {
			await client.stop();
		}
	});

	test("prompt timeout rejects and stop() reaps the child process", async () => {
		const pidFile = newPidFile();
		const client = new AcpClient({
			command: fixtureCommand(),
			env: { ...fixtureEnv("hang"), FAKE_ACP_PID_FILE: pidFile },
		});
		await client.start();
		const { sessionId } = await client.newSession(tempDir());
		await expect(client.prompt(sessionId, "never-answers", 300)).rejects.toBeInstanceOf(AcpError);
		await client.stop(sessionId);
		expect(processAlive(readPid(pidFile))).toBe(false);
	});
});

describe("ACP config", () => {
	test("loads global and project servers, project overriding a shared name", () => {
		const globalDir = tempDir();
		const projectDir = tempDir();
		writeConfig(globalDir, {
			servers: { one: { command: ["node", "one.mjs"] }, two: { command: ["node", "two.mjs"] } },
		});
		writeProjectConfig(projectDir, {
			servers: { two: { command: ["node", "two-project.mjs"], permission: "auto-approve" } },
		});
		const config = loadAcpConfig({ agentDir: globalDir, cwd: projectDir, env: {} });
		const names = config.servers.map((server) => server.name);
		expect(names).toEqual(["one", "two"]);
		const two = config.servers.find((server) => server.name === "two");
		expect(two?.command).toEqual(["node", "two-project.mjs"]);
		expect(two?.permission).toBe("auto-approve");
	});

	test("interpolates environment variables and refuses a command starting with !", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, {
			servers: {
				interpolated: { command: ["$" + "{BIN}", "--flag"], env: { TOKEN: "$" + "{SECRET}", PLAIN: "yes" } },
				dangerous: { command: ["!rm -rf /"] },
			},
		});
		const config = loadAcpConfig({
			agentDir: globalDir,
			cwd: tempDir(),
			env: { BIN: "/usr/bin/tool", SECRET: "s3cret" },
		});
		const interpolated = config.servers.find((server) => server.name === "interpolated");
		expect(interpolated?.command).toEqual(["/usr/bin/tool", "--flag"]);
		expect(interpolated?.env).toEqual({ TOKEN: "s3cret", PLAIN: "yes" });
		expect(config.servers.some((server) => server.name === "dangerous")).toBe(false);
		expect(config.problems.some((problem) => problem.includes("dangerous"))).toBe(true);
	});

	test("an invalid permission mode falls back to reject and reports a problem", () => {
		const globalDir = tempDir();
		writeConfig(globalDir, { servers: { bad: { command: ["node"], permission: "always-trust" } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {} });
		const server = config.servers.find((candidate) => candidate.name === "bad");
		expect(server?.permission).toBe("reject");
		expect(config.problems.some((problem) => problem.includes("always-trust"))).toBe(true);
	});

	test("a broken envelope reports a problem and loads no servers", () => {
		const globalDir = tempDir();
		writeFileSync(join(globalDir, "acp.json"), "not json at all");
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {} });
		expect(config.servers).toEqual([]);
		expect(config.problems.some((problem) => problem.includes("not valid JSON"))).toBe(true);
	});
});

describe("ACP task runner", () => {
	test("runs a task end to end against the fixture and reaps the child", async () => {
		const pidFile = newPidFile();
		process.env.FAKE_ACP_MODE = "happy";
		process.env.FAKE_ACP_PID_FILE = pidFile;
		const servers = [{ name: "fake", command: fixtureCommand(), permission: "reject" as const, enabled: true }];
		try {
			const result = await runAcpTask({ prompt: "do the thing" }, { cwd: tempDir() }, servers, undefined);
			expect(result.text).toBe("FAKE-ACP-OK do the thing");
			expect(result.stopReason).toBe("end_turn");
			expect(result.totalTokens).toBe(15);
			expect(result.server).toBe("fake");
		} finally {
			delete process.env.FAKE_ACP_MODE;
			delete process.env.FAKE_ACP_PID_FILE;
		}
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("an already-aborted signal rejects the task and still reaps the child", async () => {
		const pidFile = newPidFile();
		const servers = [{ name: "fake", command: fixtureCommand(), permission: "reject" as const, enabled: true }];
		const controller = new AbortController();
		controller.abort();
		process.env.FAKE_ACP_MODE = "happy";
		process.env.FAKE_ACP_PID_FILE = pidFile;
		try {
			await expect(
				runAcpTask({ prompt: "will not run" }, { cwd: tempDir() }, servers, controller.signal),
			).rejects.toThrow("ACP task aborted");
		} finally {
			delete process.env.FAKE_ACP_MODE;
			delete process.env.FAKE_ACP_PID_FILE;
		}
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("resolveServer picks the named server, then the first enabled one", () => {
		const servers = [
			{ name: "a", command: ["node"], permission: "reject" as const, enabled: false },
			{ name: "b", command: ["node"], permission: "reject" as const, enabled: true },
			{ name: "c", command: ["node"], permission: "reject" as const, enabled: true },
		];
		expect(resolveServer(servers, "c")?.name).toBe("c");
		expect(resolveServer(servers, undefined)?.name).toBe("b");
		expect(() => resolveServer(servers, "a")).toThrow(/No enabled ACP server named "a"/);
		expect(() => resolveServer([], undefined)).toThrow(/No enabled ACP server is configured/);
	});
});
