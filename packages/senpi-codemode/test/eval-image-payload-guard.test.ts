import { deflateSync } from "node:zlib";
import type { AgentToolResult } from "@code-yeongyu/senpi";
import { describe, expect, it, vi } from "vitest";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import { FakeKernel, FakeManager, fakeExtensionContext, result } from "./eval/fakes.ts";
import { runJavaScriptCell, withJavaScriptKernel } from "./eval/js-kernel-harness.ts";

type ToolContent = AgentToolResult<unknown>["content"][number];

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) {
			crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(data.length, 0);
	header.write(type, 4, 4, "ascii");
	const body = Buffer.from(data);
	const crcInput = Buffer.concat([header.subarray(4), body]);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(crcInput), 0);
	return Buffer.concat([header, body, crcBuf]);
}

function buildValidPng(width = 4, height = 4): Buffer {
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const rowSize = 1 + width * 4;
	const raw = Buffer.alloc(rowSize * height);
	for (let y = 0; y < height; y += 1) {
		raw[y * rowSize] = 0;
		for (let x = 0; x < width; x += 1) {
			const offset = y * rowSize + 1 + x * 4;
			raw[offset] = (x * 60) & 0xff;
			raw[offset + 1] = (y * 60) & 0xff;
			raw[offset + 2] = 180;
			raw[offset + 3] = 255;
		}
	}
	const compressed = deflateSync(raw);
	return Buffer.concat([
		signature,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", compressed),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function textOf(toolResult: AgentToolResult<unknown>): string {
	return toolResult.content.flatMap((part: ToolContent) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function imagesOf(toolResult: AgentToolResult<unknown>) {
	return toolResult.content.filter((part: ToolContent) => part.type === "image");
}

describe("eval image payload and broken display guards (C7, omo#12185, omo#14884)", () => {
	it("omits 440 KB dataBase64 from returned values and logs so text stays <= 2 KB (omo#12185)", async () => {
		const fakeScreenshotB64 = `iVBORw0KGgo${"A".repeat(440_000)}`;
		const screenshotResult = {
			text: "screenshot desktop 1280x720",
			details: { width: 1280, height: 720 },
			images: [{ mimeType: "image/png", dataBase64: fakeScreenshotB64 }],
			hasError: false,
		};

		await withJavaScriptKernel(async (kernel) => {
			const answerComputer = async () => {
				const call = await kernel.nextToolCall();
				kernel.deliverToolReply({ type: "tool-reply", callId: call.callId, ok: true, value: screenshotResult });
			};

			const replyReturn = answerComputer();
			const returned = await runJavaScriptCell(
				kernel,
				'return await tool.computer({ action: "screenshot" });',
				10_000,
			);
			await replyReturn;
			expect(returned.result.ok).toBe(true);
			if (!returned.result.ok) throw new Error(returned.result.error.message);
			expect(returned.result.valueRepr).toBeDefined();
			expect(Buffer.byteLength(returned.result.valueRepr ?? "", "utf8")).toBeLessThanOrEqual(2_048);
			expect(returned.result.valueRepr).not.toContain("A".repeat(128));
			expect(returned.result.valueRepr).toContain("image/png");

			const replyLog = answerComputer();
			const logged = await runJavaScriptCell(
				kernel,
				'const res = await tool.computer({ action: "screenshot" }); console.log(res);',
				10_000,
			);
			await replyLog;
			expect(logged.result.ok).toBe(true);
			const stdout = logged.messages.map((message) => (message.type === "text" ? message.data : "")).join("");
			expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(2_048);
			expect(stdout).not.toContain("A".repeat(128));
		});
	});

	it("ends the cell cleanly as an error without retaining a truncated or corrupted PNG in content (omo#14884)", async () => {
		const validPng = buildValidPng(32, 32);
		const truncatedPng = validPng.subarray(0, Math.floor(validPng.length * 0.6));
		const corruptedPng = Buffer.from(validPng);
		const idatPos = corruptedPng.indexOf("IDAT");
		corruptedPng[idatPos + 8] ^= 0xff;
		corruptedPng[idatPos + 9] ^= 0xff;

		for (const broken of [truncatedPng, corruptedPng]) {
			const kernel = new FakeKernel([
				{ type: "display", mimeType: "image/png", dataBase64: broken.toString("base64") },
				result("broken-img", ""),
			]);
			const nextKernel = new FakeKernel([result("follow-up", '"ok"')]);
			const manager = new FakeManager([["js", kernel]]);
			const tool = createEvalTool({
				enabledLanguages: { js: true, py: false, rb: false, jl: false },
				kernelManager: manager,
				cellTimeoutSeconds: 30,
				executeTool: vi.fn(),
			});

			const brokenResult = await tool.execute(
				"broken-img",
				{ language: "js", code: "display(broken)", summary: "broken png" },
				undefined,
				undefined,
				fakeExtensionContext(),
			);

			expect(imagesOf(brokenResult)).toEqual([]);
			expect(brokenResult.details.isError).toBe(true);
			expect(textOf(brokenResult)).toContain("could not be decoded");

			const okTool = createEvalTool({
				enabledLanguages: { js: true, py: false, rb: false, jl: false },
				kernelManager: new FakeManager([["js", nextKernel]]),
				cellTimeoutSeconds: 30,
				executeTool: vi.fn(),
			});
			const followUp = await okTool.execute(
				"follow-up",
				{ language: "js", code: '"ok"', summary: "follow-up" },
				undefined,
				undefined,
				fakeExtensionContext(),
			);
			expect(followUp.details.isError).toBeUndefined();
			expect(textOf(followUp)).toContain('"ok"');
		}
	});

	it("rejects a PNG decompression bomb cleanly via bounded inflateSync without OOM", async () => {
		const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(4, 0);
		ihdr.writeUInt32BE(4, 4);
		ihdr[8] = 8;
		ihdr[9] = 6;
		const bombCompressed = deflateSync(Buffer.alloc(5 * 1024 * 1024));
		const bombPng = Buffer.concat([
			signature,
			pngChunk("IHDR", ihdr),
			pngChunk("IDAT", bombCompressed),
			pngChunk("IEND", Buffer.alloc(0)),
		]);

		const kernel = new FakeKernel([
			{ type: "display", mimeType: "image/png", dataBase64: bombPng.toString("base64") },
			result("png-bomb", ""),
		]);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: vi.fn(),
		});
		const bombResult = await tool.execute(
			"png-bomb",
			{ language: "js", code: "display(bomb)", summary: "png bomb" },
			undefined,
			undefined,
			fakeExtensionContext(),
		);
		expect(imagesOf(bombResult)).toEqual([]);
		expect(bombResult.details.isError).toBe(true);
		expect(textOf(bombResult)).toContain("could not be decoded");
	});

	it("does not falsely redact BM-prefixed text buffers or non-image dataBase64 payloads", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const run = await runJavaScriptCell(
				kernel,
				'return { doc: { mimeType: "application/pdf", dataBase64: "JVBERi0xLjQK" + "B".repeat(120) }, bmText: Buffer.from("BM25 ranking algorithm notes and benchmarks") };',
				10_000,
			);
			expect(run.result.ok).toBe(true);
			if (!run.result.ok) throw new Error(run.result.error.message);
			expect(run.result.valueRepr).toContain("JVBERi0xLjQK");
			expect(run.result.valueRepr).not.toContain("omitted; use display()");
		});
	});
});
