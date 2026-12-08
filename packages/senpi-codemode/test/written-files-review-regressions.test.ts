import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelToHostMessage } from "../src/bridge/protocol.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EvalKernelRunInput, ExecuteTool } from "../src/tool/types.ts";
import { cellMayWrite } from "../src/written-files/cell-may-write.ts";
import { createDiskCwdVerdictCache } from "../src/written-files/cwd-verdict-cache.ts";
import { createNodeFsAccess } from "../src/written-files/scan-boundaries.ts";
import { SOURCE_FILE_MAX_BYTES } from "../src/written-files/source-file.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";
import { WrittenFiles } from "../src/written-files/written-files.ts";
import { FakeKernel, FakeManager, fakeExtensionContext, result } from "./eval/fakes.ts";
import { reportedPaths, writtenFilesHarness } from "./eval/written-files-fakes.ts";
import { hasPython3 } from "./py-kernel/fixtures.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class WritingKernel extends FakeKernel {
	readonly #onRun: (input: EvalKernelRunInput) => void;

	constructor(messages: KernelToHostMessage[], onRun: (input: EvalKernelRunInput) => void) {
		super(messages);
		this.#onRun = onRun;
	}

	override async run(input: EvalKernelRunInput) {
		this.#onRun(input);
		return await super.run(input);
	}
}

const unusedTool: ExecuteTool = async () => ({ content: [{ type: "text", text: "ok" }], details: {} });

describe("written-files review regressions (senpi#8078)", () => {
	it("treats JS local aliases, isolated tools aliases, and unguarded methods as mayWrite", () => {
		expect(cellMayWrite("js", 'const w = Bun.write; await w("src/a.ts", "x")', false)).toBe(true);
		expect(cellMayWrite("js", 'const { write } = Bun; await write("src/a.ts", "x")', false)).toBe(true);
		expect(cellMayWrite("js", 'const sh = tool.bash; await sh({ command: "touch a.ts" })', false)).toBe(true);
		expect(cellMayWrite("js", 'const t = tools; await t.bash({ command: "touch a.ts" })', true)).toBe(true);
		expect(cellMayWrite("js", 'const fn = tools.bash; await fn({ command: "touch a.ts" })', true)).toBe(true);
		expect(cellMayWrite("js", 'Reflect.apply(Bun.write, null, ["src/a.ts", "x"])', false)).toBe(true);
		expect(cellMayWrite("js", 'await Bun.file("src/a.ts").delete()', false)).toBe(true);
		expect(cellMayWrite("js", 'await write("src/a.ts", "x")', false)).toBe(true);
	});

	it("treats Python shell bangs, non-leading magics, f-strings, semicolon imports, and stateful methods as mayWrite", () => {
		expect(cellMayWrite("py", "!echo hi > out.txt", false)).toBe(true);
		expect(cellMayWrite("py", "x = !touch a.txt", false)).toBe(true);
		expect(cellMayWrite("py", "# comment\n%%bash\necho hi > out.txt", false)).toBe(true);
		expect(cellMayWrite("py", "f\"{open('a.txt', 'w').write('x')}\"", false)).toBe(true);
		expect(cellMayWrite("py", 'x = 1; import os; os.system("touch a.txt")', false)).toBe(true);
		expect(cellMayWrite("py", 'subprocess.run(["touch", "a.txt"])', false)).toBe(true);
		expect(cellMayWrite("py", 'os.remove("a.txt")', false)).toBe(true);
		expect(cellMayWrite("py", 'write("src/a.ts", "x")', false)).toBe(true);
	});

	it("excludes oversized files written via write() without emitting a spurious hook failure", async () => {
		const harness = writtenFilesHarness();
		harness.workspace.statusOutcome = { kind: "over_budget" };
		for (let i = 0; i < 3; i++) {
			const cell = harness.writtenFiles.open(harness.ctx);
			await cell.ready;
			await cell.settle(new AbortController().signal);
			cell.close();
		}
		const target = harness.workspace.absolute("src/huge.ts");
		const big = "x".repeat(SOURCE_FILE_MAX_BYTES + 10);
		const kernel = new WritingKernel(
			[
				{ type: "status", event: { op: "write", path: target, bytes: big.length } },
				result("oversized-write", "undefined"),
			],
			() => harness.workspace.write("src/huge.ts", big),
		);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: unusedTool,
			writtenFiles: harness.writtenFiles,
		});
		const cell = await tool.execute(
			"oversized-write",
			{ language: "js", code: 'await write("src/huge.ts", data)', summary: "oversized write" },
			undefined,
			undefined,
			harness.ctx,
		);
		expect(harness.reported).toEqual([]);
		expect(cell.details.writtenFiles).toBeUndefined();
	});

	it("does not re-inject .gitignore'd files written via write() when the repository scan is active", async () => {
		const harness = writtenFilesHarness();
		harness.workspace.ignore("dist/bundle.js");
		const target = harness.workspace.absolute("dist/bundle.js");
		const kernel = new WritingKernel(
			[{ type: "status", event: { op: "write", path: target, bytes: 12 } }, result("ignored-write", "undefined")],
			() => harness.workspace.write("dist/bundle.js", "export {};\n"),
		);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: unusedTool,
			writtenFiles: harness.writtenFiles,
		});
		const cell = await tool.execute(
			"ignored-write",
			{ language: "js", code: 'await write("dist/bundle.js", "export {};\\n")', summary: "ignored write" },
			undefined,
			undefined,
			harness.ctx,
		);
		expect(reportedPaths(harness)).toEqual([]);
		expect(cell.details.writtenFiles).toBeUndefined();
	});

	it("invalidates a cached repository prefix when a nested .git boundary is created or removed", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-nested-git-"));
		tempDirs.push(root);
		const repo = join(root, "repo");
		const sub = join(repo, "sub");
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(sub, { recursive: true });
		const cachePath = join(root, "cwd-verdicts.json");
		let nowMs = 10_000;
		let revParseCalls = 0;

		const runScan = (prefix: string) => {
			const scanner = new WorkspaceScanner({
				cwd: sub,
				artifactsDir: join(root, "artifacts"),
				cwdCache: createDiskCwdVerdictCache(cachePath, { now: () => nowMs }),
				now: () => nowMs,
				fs: { stat: async () => undefined, read: async () => undefined },
				git: async (args) => {
					if (args[0] === "rev-parse") {
						revParseCalls += 1;
						return { kind: "ok", stdout: `${repo}\n${prefix}\n` };
					}
					if (args[0] === "check-ignore") return { kind: "exit", code: 1 };
					return { kind: "ok", stdout: "# branch.oid 1111\0" };
				},
			});
			return scanner.scan();
		};

		await runScan("sub/");
		expect(revParseCalls).toBe(1);
		nowMs += 1_000;
		await runScan("sub/");
		expect(revParseCalls).toBe(1);

		mkdirSync(join(sub, ".git"));
		await runScan("");
		expect(revParseCalls).toBe(2);

		rmSync(join(sub, ".git"), { recursive: true, force: true });
		await runScan("sub/");
		expect(revParseCalls).toBe(3);
	});

	it.skipIf(!hasPython3())(
		"hooks a relative Python write() once in a real Python kernel even when scan is disabled and cwd !== process.cwd()",
		async () => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-py-write-s3-")));
			tempDirs.push(root);
			const workspace = join(root, "ws");
			mkdirSync(workspace, { recursive: true });
			const reported: unknown[] = [];
			const ctx = {
				...fakeExtensionContext(),
				cwd: workspace,
				reportToolResult: async (report: { readonly input: Record<string, unknown> }) => {
					reported.push(report.input.path);
					return { toolCallId: `py-reported-${reported.length}`, result: undefined, failures: [] };
				},
			};
			const writtenFiles = new WrittenFiles({
				cwd: workspace,
				artifactsDir: join(root, "artifacts"),
				git: async () => ({ kind: "unavailable" }),
				fs: createNodeFsAccess(),
			});
			const disableCell = writtenFiles.open(ctx);
			await disableCell.ready;
			await disableCell.settle(new AbortController().signal);
			disableCell.close();

			let forwardMessage: ((message: KernelToHostMessage) => void) | undefined;
			const kernel = await PythonKernel.start({
				interpreterPath: "python3",
				sessionId: "py-write-s3-session",
				cwd: workspace,
				connection: { port: 0, token: "unused" },
				onMessage: (message) => forwardMessage?.(message),
			});
			try {
				const tool = createEvalTool({
					enabledLanguages: { js: false, py: true, rb: false, jl: false },
					kernelManager: {
						getKernel: async (_language, onMessage) => {
							forwardMessage = onMessage;
							return kernel;
						},
					},
					cellTimeoutSeconds: 30,
					executeTool: unusedTool,
					writtenFiles,
				});
				const cell = await tool.execute(
					"py-rel-write",
					{ language: "py", code: 'write("src/py-direct.ts", "export const p = 1;\\n")', summary: "py write" },
					undefined,
					undefined,
					ctx,
				);
				expect(reported).toEqual([join(workspace, "src", "py-direct.ts")]);
				expect(cell.details.writtenFiles).toEqual({ files: ["src/py-direct.ts"], total: 1, hooked: 1 });
			} finally {
				await kernel.close();
			}
		},
	);
});
