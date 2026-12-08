import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { ExecuteTool } from "../src/tool/types.ts";
import { createGitRunner, type FileSignature, type GitOutcome } from "../src/written-files/scan-boundaries.ts";
import type { ScanFs } from "../src/written-files/workspace-fs.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";
import { WrittenFiles } from "../src/written-files/written-files.ts";
import { FakeKernel, FakeManager, fakeExtensionContext, result } from "./eval/fakes.ts";
import { writtenFilesHarness } from "./eval/written-files-fakes.ts";

const tempDirs: string[] = [];
const leakedPids: number[] = [];

afterEach(() => {
	for (const pid of leakedPids.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			continue;
		}
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const unusedTool: ExecuteTool = async () => ({ content: [{ type: "text", text: "ok" }], details: {} });

function createVirtualClock(initialMs = 1_000) {
	let currentMs = initialMs;
	let nextId = 1;
	const timers = new Map<number, { readonly atMs: number; readonly fire: () => void }>();
	return {
		now: () => currentMs,
		scheduleTimeout: (ms: number, onTimeout: () => void) => {
			const id = nextId++;
			timers.set(id, { atMs: currentMs + Math.max(0, ms), fire: onTimeout });
			return () => {
				timers.delete(id);
			};
		},
		advance(deltaMs: number): void {
			currentMs += deltaMs;
			for (const [id, entry] of [...timers]) {
				if (entry.atMs <= currentMs) {
					timers.delete(id);
					entry.fire();
				}
			}
		},
	};
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("written-files scan budget, caching, and write-skipping (L8 / senpi#7334)", () => {
	it("spawns zero git processes for cells with no possible workspace write", async () => {
		const harness = writtenFilesHarness();
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: true, rb: false, jl: false },
			kernelManager: new FakeManager([
				["js", new FakeKernel([result("c1", "2"), result("c2", "ok"), result("c3", "ok")])],
				["py", new FakeKernel([result("p1", "2")])],
			]),
			cellTimeoutSeconds: 30,
			executeTool: unusedTool,
			writtenFiles: harness.writtenFiles,
		});

		await tool.execute(
			"c1",
			{ language: "js", code: "1 + 1", summary: "pure math" },
			undefined,
			undefined,
			harness.ctx,
		);
		await tool.execute(
			"c2",
			{
				language: "js",
				code: 'const r = await tool.read({ path: "src/a.ts" }); print(r.text.length);',
				summary: "read-only tool",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		await tool.execute(
			"c3",
			{
				language: "js",
				code: 'await parallel([() => tool.grep({ pattern: "foo" }), () => tool.glob({ pattern: "**/*.ts" })]);',
				summary: "parallel read-only tools",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		await tool.execute(
			"p1",
			{ language: "py", code: 'print(len(read("README.md")))', summary: "python read-only" },
			undefined,
			undefined,
			harness.ctx,
		);

		expect(harness.workspace.gitCalls).toEqual([]);
	});

	it("caches an over-budget cwd verdict on disk so a new session waits 0 ms and spawns 0 git processes on cell 1", async () => {
		const root = makeTempDir("senpi-cwd-cache-");
		const cwd = join(root, "huge-dir");
		mkdirSync(cwd, { recursive: true });
		const cachePath = join(root, "cwd-verdicts.json");
		const clock = createVirtualClock(10_000);
		let gitCalls = 0;

		const ctx = {
			...fakeExtensionContext(),
			cwd,
			reportToolResult: async () => ({ toolCallId: "r", result: undefined, failures: [] }),
		};

		const makeWrittenFiles = (gitOutcome: GitOutcome) =>
			new WrittenFiles({
				cwd,
				artifactsDir: join(root, "artifacts"),
				cwdCachePath: cachePath,
				now: clock.now,
				git: async (args) => {
					gitCalls += 1;
					if (args[0] === "rev-parse") return { kind: "exit", code: 128 };
					if (args[0] === "init") return { kind: "ok", stdout: "" };
					return gitOutcome;
				},
				fs: {
					realpath: async (p) => p,
					lstat: async () => undefined,
					identity: async () => ({ kind: "absent" }),
					read: async () => undefined,
				},
			});

		const session1 = makeWrittenFiles({ kind: "over_budget" });
		const cell1 = session1.open(ctx);
		await cell1.ready;
		await cell1.settle(new AbortController().signal);
		cell1.close();
		expect(gitCalls).toBeGreaterThan(0);

		const callsBeforeSession2 = gitCalls;
		const session2 = makeWrittenFiles({ kind: "ok", stdout: "" });
		const cell2 = session2.open(ctx);
		await cell2.ready;
		const outcome2 = await cell2.settle(new AbortController().signal);
		cell2.close();

		expect(gitCalls).toBe(callsBeforeSession2);
		expect(outcome2).toBeUndefined();

		mkdirSync(join(cwd, ".git"));
		const session3 = makeWrittenFiles({ kind: "ok", stdout: "" });
		const cell3 = session3.open(ctx);
		await cell3.ready;
		cell3.close();
		expect(gitCalls).toBeGreaterThan(callsBeforeSession2);
	});

	it("enforces one combined deadline across git and stat phases and counts a slow stat phase as over budget", async () => {
		const clock = createVirtualClock(5_000);
		const sig: FileSignature = { size: 10, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
		const statHold = Promise.withResolvers<FileSignature | undefined>();
		const observedTimeouts: number[] = [];

		const fs: ScanFs = {
			stat: async (path) => {
				if (path.endsWith("slow.ts")) return await statHold.promise;
				return sig;
			},
			read: async () => undefined,
		};

		const scanner = new WorkspaceScanner({
			cwd: "/repo",
			artifactsDir: "/artifacts",
			timeoutMs: 500,
			now: clock.now,
			scheduleTimeout: clock.scheduleTimeout,
			fs,
			git: async (args, options) => {
				observedTimeouts.push(options.timeoutMs);
				if (args[0] === "rev-parse") {
					clock.advance(200);
					return { kind: "ok", stdout: "/repo\n\n" };
				}
				clock.advance(150);
				return { kind: "ok", stdout: "# branch.oid 1111\0? slow.ts\0" };
			},
		});

		const pending = scanner.scan();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		expect(observedTimeouts).toEqual([500, 300]);

		clock.advance(150);
		const outcome = await pending;
		statHold.resolve(sig);

		expect(outcome).toEqual({ kind: "skipped", reason: "over_budget" });
	});

	it.skipIf(process.platform === "win32")("kills a SIGTERM-ignoring git child and settles within 600 ms", async () => {
		const root = makeTempDir("senpi-sigterm-git-");
		const pidFile = join(root, "child.pid");
		const fakeGit = join(root, "git");
		writeFileSync(
			fakeGit,
			[
				"#!/bin/sh",
				`exec "${process.execPath}" -e 'const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 60000);'`,
			].join("\n"),
		);
		chmodSync(fakeGit, 0o755);

		const runner = createGitRunner(() => ({
			...process.env,
			PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
		}));

		const started = Date.now();
		const settled = await Promise.race([
			runner(["status"], { cwd: root, timeoutMs: 200 }),
			new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1_500)),
		]);
		const elapsedMs = Date.now() - started;

		let childPid: number | undefined;
		try {
			childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
			if (Number.isInteger(childPid)) leakedPids.push(childPid);
		} catch {
			childPid = undefined;
		}

		expect(settled).toEqual({ kind: "over_budget" });
		expect(elapsedMs).toBeLessThan(600);
		if (childPid !== undefined && Number.isInteger(childPid)) {
			await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 2_000 });
		}
	});
});
