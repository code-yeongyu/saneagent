import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@code-yeongyu/senpi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCodemodeSettings } from "../../src/config/settings.ts";
import { OutputSink } from "../../src/output/streaming-output.ts";
import { createEvalTool } from "../../src/tool/eval-tool.ts";
import { FakeKernel, FakeManager, fakeExtensionContext, result } from "../eval/fakes.ts";

type ToolContent = AgentToolResult<unknown>["content"][number];
const MIB = 1024 * 1024;
const cleanupDirs: string[] = [];

afterEach(async () => {
	await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "senpi-c6-c8-"));
	cleanupDirs.push(dir);
	return dir;
}

function textOf(toolResult: AgentToolResult<unknown>): string {
	return toolResult.content
		.filter((part): part is Extract<ToolContent, { type: "text" }> => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

describe("artifact cap 16 MiB (C8) and inline cell cap 36,864 B (C6)", () => {
	it("caps a 100 MiB spilled artifact at 16 MiB + 4 KiB (3 MiB head + tail) with an omitted-bytes marker (C8)", async () => {
		const dir = await tempDir();
		const artifactPath = join(dir, "huge.log");
		const sink = new OutputSink({ artifactPath, headBytes: 20_480, spillThreshold: 16_384 });
		const headTag = "HEAD-MARKER-START\n";
		const tailTag = "\nTAIL-MARKER-END\n";
		sink.push(headTag);
		const oneMibChunk = `${"a".repeat(1023)}\n`.repeat(1024);
		for (let index = 0; index < 100; index += 1) sink.push(oneMibChunk);
		sink.push(tailTag);

		const summary = await sink.dump();

		expect(summary.artifactId).toBe(artifactPath);
		const info = await stat(artifactPath);
		expect(info.size).toBeLessThanOrEqual(16 * MIB + 4 * 1024);
		expect(info.size).toBeGreaterThan(15 * MIB);

		const raw = await readFile(artifactPath, "utf8");
		expect(raw.startsWith(headTag)).toBe(true);
		expect(raw.endsWith(tailTag)).toBe(true);
		expect(raw).toMatch(/bytes omitted/u);
	});

	it("preserves UTF-8 boundaries and tail when multibyte chunks cross the artifact head limit (C8)", async () => {
		const dir = await tempDir();
		const artifactPath = join(dir, "multibyte.log");
		const sink = new OutputSink({
			artifactPath,
			headBytes: 256,
			spillThreshold: 128,
			artifactMaxBytes: 2_048,
			artifactHeadBytes: 512,
		});
		sink.push("a".repeat(510));
		for (let index = 0; index < 400; index += 1) sink.push("한글테스트\n");
		sink.push("FINAL-ASCII-TAIL\n");

		await sink.dump();

		const raw = await readFile(artifactPath, "utf8");
		expect(raw).not.toContain("\uFFFD");
		expect(raw.startsWith("a".repeat(510))).toBe(true);
		expect(raw.endsWith("FINAL-ASCII-TAIL\n")).toBe(true);
		expect(raw).toMatch(/bytes omitted/u);
	});

	it("keeps the head intact and stays within cap when outputSink.tailBytes is 0 (C6)", async () => {
		const dir = await tempDir();
		const kernel = new FakeKernel([
			{ type: "text", stream: "stdout", data: `HEAD-ZERO-TAIL\n${"x".repeat(40)}\n`.repeat(1_000) },
			result("c6-zero-tail", ""),
		]);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: vi.fn(),
			artifactsDir: dir,
			settings: {
				...defaultCodemodeSettings,
				outputSink: { headBytes: 2_048, tailBytes: 0, maxColumns: 768 },
			},
		});

		const toolResult = await tool.execute(
			"c6-zero-tail",
			{ language: "js", code: "emit()", summary: "zero tail" },
			undefined,
			undefined,
			fakeExtensionContext(),
		);

		const text = textOf(toolResult);
		expect(text).toContain("HEAD-ZERO-TAIL");
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(2_048);
	});

	it("caps inline eval text at 36,864 B (20,480 head + 16,384 tail) on a 10 MB cell with sizes and artifact path (C6)", async () => {
		expect(defaultCodemodeSettings.outputSink.headBytes).toBe(20_480);
		expect(defaultCodemodeSettings.outputSink.tailBytes).toBe(16_384);

		const dir = await tempDir();
		const line = `${"0123456789".repeat(10)}\n`;
		const tenMbChunks = Array.from({ length: 10 }, (_, index) => ({
			type: "text" as const,
			stream: "stdout" as const,
			data: `CHUNK-${index}-START\n${line.repeat(10_200)}CHUNK-${index}-END\n`,
		}));
		const kernel = new FakeKernel([...tenMbChunks, result("c6-10mb", "")]);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: vi.fn(),
			artifactsDir: dir,
		});

		const toolResult = await tool.execute(
			"c6-10mb",
			{ language: "js", code: "emit10mb()", summary: "10 MB output" },
			undefined,
			undefined,
			fakeExtensionContext(),
		);

		const text = textOf(toolResult);
		const meta = toolResult.details.meta;
		expect(meta).toBeDefined();
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(36_864);
		expect(text).toContain("CHUNK-0-START");
		expect(text).toContain("CHUNK-9-END");
		expect(text).toContain(`kept ${meta?.outputBytes} of ${meta?.totalBytes} bytes`);
		expect(meta?.artifactId).toBeDefined();
		if (meta?.artifactId !== undefined) expect(text).toContain(meta.artifactId);
	});
});
