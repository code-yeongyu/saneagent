import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@code-yeongyu/senpi";
import { afterEach, describe, expect, it, vi } from "vitest";
import senpiCodemode, { type CodemodeExtensionAPI } from "../src/index.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";
import { QueuedFakeKernel } from "./eval/queued-fake.ts";

// oh-my-openagent#14390: a full session stop ends every detached eval cell (where agent() fan-outs and workflow runs
// live), reports it, and the cancelled cell does not wake the session it stopped.

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

class StopPi {
	readonly handlers: Array<{ readonly event: string; readonly handler: Handler }> = [];
	readonly messages: unknown[] = [];
	readonly activeTools = new Set<string>(["eval"]);
	evalTool: Parameters<CodemodeExtensionAPI["registerTool"]>[0] | undefined;
	registerTool(tool: Parameters<CodemodeExtensionAPI["registerTool"]>[0]): void {
		this.activeTools.add(tool.name);
		if (tool.name === "eval") this.evalTool = tool;
	}
	registerRemovedToolHint(): void {}
	on(event: string, handler: Handler): void {
		this.handlers.push({ event, handler });
	}
	getActiveTools(): string[] {
		return [...this.activeTools];
	}
	getAllTools(): readonly { readonly name: string }[] {
		return [...this.activeTools].map((name) => ({ name }));
	}
	setActiveTools(): void {}
	async executeTool(): Promise<never> {
		throw new Error("nested tool execution was not expected");
	}
	sendMessage(message: unknown): void {
		this.messages.push(message);
	}
	async emit(event: string, payload: unknown, ctx: ExtensionContext): Promise<unknown[]> {
		const answers: unknown[] = [];
		for (const entry of this.handlers.filter((handler) => handler.event === event))
			answers.push(await entry.handler(payload, ctx));
		return answers;
	}
}

const dirs: string[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

class UninterruptibleKernel extends QueuedFakeKernel {
	override async interrupt(reason?: string): Promise<never> {
		this.interrupts.push(reason);
		throw new Error("kernel did not answer the interrupt");
	}
}

async function started(kernel = new QueuedFakeKernel()) {
	const cwd = await mkdtemp(join(tmpdir(), "senpi-codemode-stop-"));
	dirs.push(cwd);
	await mkdir(join(cwd, ".senpi"));
	await writeFile(
		join(cwd, ".senpi", "codemode.json"),
		JSON.stringify({ languages: { js: true, py: false, rb: false, jl: false }, cellTimeoutSeconds: 1 }),
	);
	const pi = new StopPi();
	const base = fakeExtensionContext();
	const ctx: ExtensionToolContext = {
		...base,
		cwd,
		mode: "tui",
		sessionManager: {
			...base.sessionManager,
			getSessionId: () => "stop-test-session",
			getSessionFile: () => join(cwd, "session.jsonl"),
		},
	};
	senpiCodemode(pi, {
		createSessionManager: () => ({
			getKernel: async () => kernel,
			dispose: async () => {},
			complete: async () => ({ text: "", details: { model: "unused", structured: false } }),
		}),
	});
	await pi.emit("session_start", { reason: "startup" }, ctx);
	const tool = pi.evalTool;
	if (tool === undefined) throw new Error("eval tool was not registered");
	return { pi, kernel, ctx, tool };
}

describe("codemode session stop (oh-my-openagent#14390)", () => {
	it("stops every detached cell, reports it, and does not wake the stopped session", async () => {
		const { pi, kernel, ctx, tool } = await started();
		vi.useFakeTimers();
		const admitted = kernel.admitted("fanout");
		const pending = tool.execute(
			"fanout",
			{ language: "js", code: "await workflow()", summary: "review fan-out" },
			undefined,
			undefined,
			ctx,
		);
		await admitted;
		await vi.advanceTimersByTimeAsync(1000);
		await pending;
		const before = await tool.execute("list-before", { action: "list" }, undefined, undefined, ctx);
		expect(before.details.cells).toMatchObject([{ cellId: "fanout", state: "detached" }]);

		const [answer] = await pi.emit("session_stop", { type: "session_stop", requestedBy: "user" }, ctx);

		expect(answer).toEqual({
			stopped: [{ kind: "eval_cell", id: "fanout", label: "review fan-out" }],
			failed: [],
		});
		expect(kernel.interrupts).toEqual(["Session stopped; detached eval cell cancelled"]);
		const after = await tool.execute("list-after", { action: "list" }, undefined, undefined, ctx);
		expect(after.details.cells).toMatchObject([{ cellId: "fanout", state: "cancelled" }]);
		// Shutdown flushes every queued notice: a cell the stop cancelled must have queued none.
		await pi.emit("session_shutdown", {}, ctx);
		expect(pi.messages).toEqual([]);
	});

	it("reports a detached cell whose kernel refuses the interrupt under failed, with the reason", async () => {
		const { pi, kernel, ctx, tool } = await started(new UninterruptibleKernel());
		vi.useFakeTimers();
		const admitted = kernel.admitted("stuck");
		const pending = tool.execute(
			"stuck",
			{ language: "js", code: "await workflow()", summary: "stuck fan-out" },
			undefined,
			undefined,
			ctx,
		);
		await admitted;
		await vi.advanceTimersByTimeAsync(1000);
		await pending;

		const [answer] = await pi.emit("session_stop", { type: "session_stop", requestedBy: "user" }, ctx);

		expect(answer).toEqual({
			stopped: [],
			failed: [
				{
					kind: "eval_cell",
					id: "stuck",
					label: "stuck fan-out",
					reason: "Error: kernel did not answer the interrupt",
				},
			],
		});
	});

	it("answers nothing when no detached cell is running", async () => {
		const { pi, kernel, ctx } = await started();
		const answers = await pi.emit("session_stop", { type: "session_stop", requestedBy: "agent" }, ctx);
		expect(answers).toEqual([undefined]);
		expect(kernel.interrupts).toEqual([]);
		await pi.emit("session_shutdown", {}, ctx);
	});
});
