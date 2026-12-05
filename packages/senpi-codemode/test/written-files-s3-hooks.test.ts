import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { KernelToHostMessage } from "../src/bridge/protocol.ts";
import { createExecuteTool } from "../src/extension/runtime-factory.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EvalKernelRunInput, ExecuteTool } from "../src/tool/types.ts";
import { observeModelWrites } from "../src/written-files/model-writes.ts";
import { FakeKernel, FakeManager, result } from "./eval/fakes.ts";
import { openCell, outcomeFiles } from "./eval/written-files-barriers.ts";
import { reportedPaths, type WrittenFilesHarness, writtenFilesHarness } from "./eval/written-files-fakes.ts";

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

function makeEval(harness: WrittenFilesHarness, kernel: FakeKernel, executeTool: ExecuteTool = unusedTool) {
	return createEvalTool({
		enabledLanguages: { js: true, py: false, rb: false, jl: false },
		kernelManager: new FakeManager([["js", kernel]]),
		cellTimeoutSeconds: 30,
		executeTool,
		writtenFiles: harness.writtenFiles,
	});
}

describe("written-files hooks safety parity (S3 / senpi#7334)", () => {
	it("hooks files written via prelude write() exactly once even after the workspace scan is disabled for the session", async () => {
		const harness = writtenFilesHarness();
		harness.workspace.statusOutcome = { kind: "over_budget" };
		for (let i = 0; i < 3; i++) {
			const cell = harness.writtenFiles.open(harness.ctx);
			await cell.ready;
			await cell.settle(new AbortController().signal);
			cell.close();
		}
		const gitCallsAfterDisable = harness.workspace.gitCalls.length;

		const target = harness.workspace.absolute("src/direct.ts");
		const source = "export const direct = 1;\n";
		const kernel = new WritingKernel(
			[
				{ type: "status", event: { op: "write", path: target, bytes: source.length } },
				result("write-after-off", "undefined"),
			],
			() => harness.workspace.write("src/direct.ts", source),
		);
		const tool = makeEval(harness, kernel);
		const cell = await tool.execute(
			"write-after-off",
			{
				language: "js",
				code: 'await write("src/direct.ts", "export const direct = 1;\\n")',
				summary: "write helper",
			},
			undefined,
			undefined,
			harness.ctx,
		);

		expect(harness.workspace.gitCalls.length).toBe(gitCallsAfterDisable);
		expect(reportedPaths(harness)).toEqual([target]);
		expect(cell.details.writtenFiles).toEqual({ files: ["src/direct.ts"], total: 1, hooked: 1 });
	});

	it("hooks a file written via tool.write with a file:// URL exactly once (not a second time by the scan)", async () => {
		const harness = writtenFilesHarness();
		const target = harness.workspace.absolute("src/from-url.ts");
		const fileUrl = pathToFileURL(target).href;
		let pipelineHookRuns = 0;
		const executeTool = createExecuteTool(
			{
				executeTool: async (_toolName, params) => {
					harness.workspace.write("src/from-url.ts", String(Reflect.get(Object(params), "content")));
					pipelineHookRuns += 1;
					return { content: [{ type: "text", text: `Successfully wrote to ${target}` }], details: {} };
				},
				getActiveTools: () => ["write"],
				getAllTools: () => [],
			},
			new Set(["write"]),
			(toolName, params) => harness.writtenFiles.noteToolCall(toolName, params),
		);
		const kernel = new FakeKernel([
			{
				type: "tool-call",
				callId: "c1",
				toolName: "write",
				args: { path: fileUrl, content: "export const u = 1;\n" },
			},
			result("url-write", "undefined"),
		]);
		const tool = makeEval(harness, kernel, executeTool);

		const cell = await tool.execute(
			"url-write",
			{ language: "js", code: "work()", summary: "write via file url" },
			undefined,
			undefined,
			harness.ctx,
		);

		expect({ pipelineHookRuns, reported: harness.reported, writtenFiles: cell.details.writtenFiles }).toEqual({
			pipelineHookRuns: 1,
			reported: [],
			writtenFiles: undefined,
		});
	});

	it("does not hand a file with invalid UTF-8 beyond the first 8 KiB to write hooks", async () => {
		const harness = writtenFilesHarness();
		const head = new TextEncoder().encode("a".repeat(9_000));
		const invalidTail = new Uint8Array([0xff, 0xfe, 0x80]);
		const combined = new Uint8Array(head.length + invalidTail.length);
		combined.set(head, 0);
		combined.set(invalidTail, head.length);

		const cell1 = await openCell(harness);
		harness.workspace.write("src/mixed.ts", combined);
		const outcome1 = await cell1.settle(new AbortController().signal);
		cell1.close();

		const cell2 = await openCell(harness);
		const outcome2 = await cell2.settle(new AbortController().signal);
		cell2.close();

		expect(harness.reported).toEqual([]);
		expect(outcome1).toBeUndefined();
		expect(outcome2).toBeUndefined();
	});

	it("releases a model write hold when tool_execution_end arrives before realpath resolves (senpi#7334)", async () => {
		const harness = writtenFilesHarness();
		const realpathGate = Promise.withResolvers<void>();
		const originalRealpath = harness.workspace.fs.realpath;
		let gateActive = true;
		harness.workspace.fs.realpath = async (path) => {
			if (gateActive && path.endsWith("raced.ts")) await realpathGate.promise;
			return await originalRealpath(path);
		};

		const handlers = new Map<string, (event: unknown) => unknown>();
		observeModelWrites(
			(event, handler) => handlers.set(event, handler),
			() => harness.writtenFiles,
		);

		const startPromise = handlers.get("tool_call_ready")?.({
			type: "tool_call_ready",
			toolCallId: "m1",
			toolName: "write",
			input: { path: "src/raced.ts", content: "export const m = 1;\n" },
		});
		await Promise.resolve();
		const endPromise = handlers.get("tool_execution_end")?.({
			type: "tool_execution_end",
			toolCallId: "m1",
			toolName: "write",
			isError: true,
		});
		await Promise.resolve();
		gateActive = false;
		realpathGate.resolve();
		await Promise.all([startPromise, endPromise]);

		const cell = await openCell(harness);
		harness.workspace.write("src/raced.ts", "export const c = 2;\n");
		const outcome = outcomeFiles(await cell.settle(new AbortController().signal));
		cell.close();

		expect(outcome).toEqual({ files: ["src/raced.ts"], total: 1, hooked: 1 });
	});
});
