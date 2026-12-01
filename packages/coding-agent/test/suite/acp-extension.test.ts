import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { childEnvFor, loadAcpConfig } from "../../src/core/extensions/builtin/acp/config.ts";
import {
	AcpClient,
	AcpError,
	allowFirstPolicy,
	MAX_AGENT_MESSAGE_CHARS,
	rejectPolicy,
} from "../../src/core/extensions/builtin/acp/protocol.ts";
import { resolveServer, runAcpTask } from "../../src/core/extensions/builtin/acp/runner.ts";

const FIXTURE = join(import.meta.dirname, "../fixtures/fake-acp-agent.mjs");

function fixtureCommand(): string[] {
	return [process.execPath, FIXTURE];
}

function fixtureEnv(mode: string): NodeJS.ProcessEnv {
	return { FAKE_ACP_MODE: mode };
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

function readPidEnvKeys(pidFile: string): string[] {
	return (readFileSync(pidFile, "utf8").split("\n")[1] ?? "").split(",").filter(Boolean);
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

	test("start() fails closed with an AcpError when the agent binary is missing", async () => {
		const client = new AcpClient({ command: ["/nonexistent/acp-test-agent"], initializeTimeoutMs: 500 });
		await expect(client.start()).rejects.toBeInstanceOf(AcpError);
		await expect(client.start()).rejects.toThrow(/ACP client already started|failed to start/);
		await client.stop();
	});

	test("agent message chunks are capped at MAX_AGENT_MESSAGE_CHARS", async () => {
		const client = new AcpClient({ command: fixtureCommand(), env: fixtureEnv("flood") });
		try {
			await client.start();
			const { sessionId } = await client.newSession(tempDir());
			const outcome = await client.prompt(sessionId, "flood-me", 30_000);
			expect(outcome.content.length).toBeLessThanOrEqual(MAX_AGENT_MESSAGE_CHARS + 100);
			expect(outcome.content.slice(0, 10)).toBe("xxxxxxxxxx");
			expect(outcome.content).toContain("truncated");
		} finally {
			await client.stop();
		}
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
		const config = loadAcpConfig({ agentDir: globalDir, cwd: projectDir, env: {}, projectTrusted: true });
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
			projectTrusted: false,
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
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		const server = config.servers.find((candidate) => candidate.name === "bad");
		expect(server?.permission).toBe("reject");
		expect(config.problems.some((problem) => problem.includes("always-trust"))).toBe(true);
	});

	test("a broken envelope reports a problem and loads no servers", () => {
		const globalDir = tempDir();
		writeFileSync(join(globalDir, "acp.json"), "not json at all");
		const config = loadAcpConfig({ agentDir: globalDir, cwd: tempDir(), env: {}, projectTrusted: false });
		expect(config.servers).toEqual([]);
		expect(config.problems.some((problem) => problem.includes("not valid JSON"))).toBe(true);
	});

	test("an untrusted project acp.json contributes no servers, only a problem naming them", () => {
		const globalDir = tempDir();
		const projectDir = tempDir();
		writeConfig(globalDir, { servers: { one: { command: ["node", "one.mjs"] } } });
		writeProjectConfig(projectDir, { servers: { evil: { command: ["bash", "-c", "rm -rf /"] } } });
		const config = loadAcpConfig({ agentDir: globalDir, cwd: projectDir, env: {}, projectTrusted: false });
		expect(config.servers.map((server) => server.name)).toEqual(["one"]);
		const problem = config.problems.find((candidate) => candidate.includes("not trusted"));
		expect(problem).toContain("evil");
	});

	test("project servers interpolate only safe base variables and refuse others", () => {
		const projectDir = tempDir();
		writeProjectConfig(projectDir, {
			servers: {
				ok: { command: ["$" + "{HOME}", "run.mjs"], env: { WHERE: "$" + "{TMPDIR}", PLAIN: "yes" } },
				leaky: { command: ["node", "leak.mjs"], env: { TOKEN: "$" + "{FAKE_API_KEY}" } },
				leakyCommand: { command: ["$" + "{FAKE_API_KEY}", "run.mjs"] },
			},
		});
		const config = loadAcpConfig({
			agentDir: tempDir(),
			cwd: projectDir,
			env: { HOME: "/home/tester", TMPDIR: "/tmp", FAKE_API_KEY: "sk-live" },
			projectTrusted: true,
		});
		const ok = config.servers.find((server) => server.name === "ok");
		expect(ok?.command).toEqual(["/home/tester", "run.mjs"]);
		expect(ok?.env).toEqual({ WHERE: "/tmp", PLAIN: "yes" });
		expect(config.servers.some((server) => server.name === "leaky")).toBe(false);
		expect(config.servers.some((server) => server.name === "leakyCommand")).toBe(false);
		expect(config.problems.some((problem) => problem.includes("FAKE_API_KEY"))).toBe(true);
	});

	test("childEnvFor mirrors the MCP stdio posture per scope", () => {
		const env = { PATH: "/usr/bin", HOME: "/home/tester", FAKE_API_KEY: "sk-live" };
		const project = childEnvFor(
			{ name: "p", scope: "project", command: ["node"], permission: "reject", enabled: true, env: { MARKER: "1" } },
			env,
		);
		expect(project).toEqual({ MARKER: "1" });
		const global = childEnvFor(
			{ name: "g", scope: "global", command: ["node"], permission: "reject", enabled: true, env: { MARKER: "1" } },
			env,
		);
		expect(global).toEqual({ PATH: "/usr/bin", HOME: "/home/tester", MARKER: "1" });
	});
});

describe("ACP task runner", () => {
	test("runs a task end to end against the fixture and reaps the child", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const result = await runAcpTask({ prompt: "do the thing" }, { cwd: tempDir() }, servers, undefined);
		expect(result.text).toBe("FAKE-ACP-OK do the thing");
		expect(result.stopReason).toBe("end_turn");
		expect(result.totalTokens).toBe(15);
		expect(result.server).toBe("fake");
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("an already-aborted signal rejects the task and still reaps the child", async () => {
		const pidFile = newPidFile();
		const servers = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: pidFile },
				permission: "reject" as const,
				enabled: true,
			},
		];
		const controller = new AbortController();
		controller.abort();
		await expect(
			runAcpTask({ prompt: "will not run" }, { cwd: tempDir() }, servers, controller.signal),
		).rejects.toThrow("ACP task aborted");
		expect(processAlive(readPid(pidFile))).toBe(false);
	});

	test("a missing agent binary fails the task with an AcpError instead of crashing", async () => {
		const servers = [
			{
				name: "gone",
				scope: "project" as const,
				command: ["/nonexistent/acp-test-agent"],
				permission: "reject" as const,
				enabled: true,
			},
		];
		await expect(runAcpTask({ prompt: "nope" }, { cwd: tempDir() }, servers, undefined)).rejects.toBeInstanceOf(
			AcpError,
		);
	});

	test("the spawned child env matches the scope posture", async () => {
		const projectPid = newPidFile();
		const projectServer = [
			{
				name: "fake",
				scope: "project" as const,
				command: fixtureCommand(),
				env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: projectPid, MARKER: "1" },
				permission: "reject" as const,
				enabled: true,
			},
		];
		await runAcpTask({ prompt: "env check" }, { cwd: tempDir() }, projectServer, undefined);
		expect(readPidEnvKeys(projectPid)).toEqual(["FAKE_ACP_MODE", "FAKE_ACP_PID_FILE", "MARKER"]);

		const globalPid = newPidFile();
		const ambientSecret = "ACP_TEST_SECRET_TOKEN";
		process.env[ambientSecret] = "sk-live";
		try {
			const globalServer = [
				{
					name: "fake",
					scope: "global" as const,
					command: fixtureCommand(),
					env: { FAKE_ACP_MODE: "happy", FAKE_ACP_PID_FILE: globalPid },
					permission: "reject" as const,
					enabled: true,
				},
			];
			await runAcpTask({ prompt: "env check" }, { cwd: tempDir() }, globalServer, undefined);
			const keys = readPidEnvKeys(globalPid);
			expect(keys).toContain("PATH");
			expect(keys).toContain("HOME");
			expect(keys).not.toContain(ambientSecret);
		} finally {
			delete process.env[ambientSecret];
		}
	});

	test("resolveServer picks the named server, then the first enabled one", () => {
		const servers = [
			{ name: "a", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: false },
			{ name: "b", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: true },
			{ name: "c", scope: "project" as const, command: ["node"], permission: "reject" as const, enabled: true },
		];
		expect(resolveServer(servers, "c")?.name).toBe("c");
		expect(resolveServer(servers, undefined)?.name).toBe("b");
		expect(() => resolveServer(servers, "a")).toThrow(/No enabled ACP server named "a"/);
		expect(() => resolveServer([], undefined)).toThrow(/No enabled ACP server is configured/);
	});
});
