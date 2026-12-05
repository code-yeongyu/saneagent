import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runEvalSchema } from "../src/bridges/schema-bridge.ts";
import { type CapturedJavaScriptRun, runJavaScriptCell, withJavaScriptKernel } from "./eval/js-kernel-harness.ts";

function textOf(run: CapturedJavaScriptRun): string {
	return run.messages.map((message) => (message.type === "text" ? message.data : "")).join("");
}

function stderrOf(run: CapturedJavaScriptRun): string {
	return run.messages
		.map((message) => (message.type === "text" && message.stream === "stderr" ? message.data : ""))
		.join("");
}

function displaysOf(run: CapturedJavaScriptRun) {
	return run.messages.filter((message) => message.type === "display");
}

describe("JavaScript kernel Promise honesty and tool_schema refusal (C5, #8064, #6215)", () => {
	it("emits a one-line await guidance naming the helper for the #8064 console.log repro", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "senpi-c5-repro-"));
		await writeFile(join(cwd, "sample.txt"), "hello world\n", "utf8");
		try {
			await withJavaScriptKernel(
				async (kernel) => {
					const run = await runJavaScriptCell(kernel, 'const t = read("sample.txt");\nconsole.log(t);');
					expect(run.result.ok).toBe(true);
					const combined = textOf(run);
					expect(combined).toContain("read");
					expect(combined).toContain("await");
					const noticeLines = stderrOf(run)
						.split("\n")
						.filter((line) => line.includes("await"));
					expect(noticeLines).toHaveLength(1);
				},
				{ cwd },
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("emits guidance instead of {} for display(promise) and returned objects containing a Promise", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "senpi-c5-display-"));
		await writeFile(join(cwd, "sample.txt"), "hello\n", "utf8");
		try {
			await withJavaScriptKernel(
				async (kernel) => {
					const displayed = await runJavaScriptCell(kernel, 'display(read("sample.txt"));');
					expect(displayed.result.ok).toBe(true);
					expect(displaysOf(displayed)).toHaveLength(0);
					expect(textOf(displayed)).toContain("read");
					expect(textOf(displayed)).toContain("await");

					const returned = await runJavaScriptCell(kernel, 'const t = read("sample.txt");\nreturn { t };');
					expect(returned.result.ok).toBe(true);
					if (!returned.result.ok) throw new Error(returned.result.error.message);
					expect(returned.result.valueRepr).not.toBe('{"t":{}}');
					expect(returned.result.valueRepr).toContain("await");
					expect(returned.result.valueRepr).toContain("read");
				},
				{ cwd },
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("emits one bounded notice (<= 300 B) when helper Promises remain un-awaited at cell end", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "senpi-c5-cell-end-"));
		await writeFile(join(cwd, "sample.txt"), "hello\n", "utf8");
		try {
			await withJavaScriptKernel(
				async (kernel) => {
					const run = await runJavaScriptCell(kernel, 'read("sample.txt");\nwrite("out.txt", "ok");\n"done"');
					expect(run.result.ok).toBe(true);
					const stderr = stderrOf(run);
					const noticeLines = stderr
						.trim()
						.split("\n")
						.filter((line) => line.length > 0);
					expect(noticeLines).toHaveLength(1);
					expect(noticeLines[0]).toContain("await");
					expect(noticeLines[0]).toContain("read");
					expect(Buffer.byteLength(stderr, "utf8")).toBeLessThanOrEqual(300);

					const clean = await runJavaScriptCell(
						kernel,
						'const body = await read("sample.txt");\nconsole.log(body);',
					);
					expect(clean.result.ok).toBe(true);
					expect(stderrOf(clean)).toBe("");

					const cyclic = await runJavaScriptCell(
						kernel,
						'const o = { p: read("sample.txt") }; o.self = o; display(o);',
					);
					expect(cyclic.result.ok).toBe(true);
					expect(stderrOf(cyclic)).toContain("read");
					expect(stderrOf(cyclic)).toContain("await");
				},
				{ cwd },
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("refuses tool_schema() for an unknown tool name at the call site (#6215)", async () => {
		const knownTools = [{ name: "bash", description: "Run shell.", parameters: { type: "object" } }] as const;
		await withJavaScriptKernel(async (kernel) => {
			const answerNext = async () => {
				const call = await kernel.nextToolCall();
				try {
					const value = runEvalSchema(call.args, { listTools: () => knownTools });
					kernel.deliverToolReply({ type: "tool-reply", callId: call.callId, ok: true, value });
				} catch (error) {
					kernel.deliverToolReply({
						type: "tool-reply",
						callId: call.callId,
						ok: false,
						error: { message: error instanceof Error ? error.message : String(error) },
					});
				}
			};

			const replyA = answerNext();
			const caught = await runJavaScriptCell(
				kernel,
				'try { await tool_schema("definitely-not-a-tool"); return "unexpected"; } catch (e) { return e.message; }',
				10_000,
			);
			await replyA;
			expect(caught.result.ok).toBe(true);
			if (caught.result.ok) expect(caught.result.valueRepr).toContain("definitely-not-a-tool");

			const replyB = answerNext();
			const bare = await runJavaScriptCell(kernel, 'tool_schema("definitely-not-a-tool")', 10_000);
			await replyB;
			expect(bare.result.ok).toBe(false);
			if (!bare.result.ok) expect(bare.result.error.message).toContain("definitely-not-a-tool");
		});
	});
});
