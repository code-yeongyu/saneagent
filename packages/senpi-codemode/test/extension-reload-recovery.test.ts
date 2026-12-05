import type { ExtensionContext, ExtensionToolContext } from "@code-yeongyu/senpi";
import { describe, expect, it } from "vitest";
import type { CodemodeSessionManager } from "../src/extension/session-manager.ts";
import senpiCodemode, { type CodemodeExtensionAPI } from "../src/index.ts";
import { EVAL_EXECUTION_EVENT } from "../src/tool/eval-execution-event.ts";
import { FakeKernel, fakeExtensionContext } from "./eval/fakes.ts";

interface RegisteredHandler {
	readonly event: string;
	readonly handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void;
}

class FakePi implements CodemodeExtensionAPI {
	readonly handlers: RegisteredHandler[] = [];
	readonly activeTools = new Set<string>(["eval"]);
	readonly emittedEvents: Array<{ readonly channel: string; readonly data: unknown }> = [];
	registeredTool: Parameters<CodemodeExtensionAPI["registerTool"]>[0] | undefined;

	readonly events = {
		emit: (channel: string, data: unknown): void => {
			this.emittedEvents.push({ channel, data });
		},
		on: (): (() => void) => () => {},
	};

	registerTool(tool: Parameters<CodemodeExtensionAPI["registerTool"]>[0]): void {
		this.activeTools.add(tool.name);
		if (tool.name === "eval") this.registeredTool = tool;
	}

	registerRemovedToolHint(): void {}

	on(event: string, handler: RegisteredHandler["handler"]): void {
		this.handlers.push({ event, handler });
	}

	getActiveTools(): string[] {
		return [...this.activeTools];
	}

	getAllTools(): readonly { readonly name: string }[] {
		return [...this.activeTools].map((name) => ({ name }));
	}

	setActiveTools(toolNames: string[]): void {
		this.activeTools.clear();
		for (const name of toolNames) this.activeTools.add(name);
	}

	async executeTool(): Promise<never> {
		throw new Error("nested tool execution was not expected");
	}

	sendMessage(): void {}
}

async function emit(pi: FakePi, eventName: string, event: unknown, ctx: ExtensionContext): Promise<void> {
	for (const entry of pi.handlers) {
		if (entry.event === eventName) await entry.handler(event, ctx);
	}
}

function makeManager(): CodemodeSessionManager & { readonly isDisposed: () => boolean } {
	let disposed = false;
	const kernel = new FakeKernel([
		{ type: "result", cellId: "c1", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c2", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c2b", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c3", ok: true, valueRepr: "42", durationMs: 1 },
	]);
	return {
		isDisposed: () => disposed,
		getKernel: async () => kernel,
		complete: async () => {
			throw new Error("unused");
		},
		dispose: async () => {
			disposed = true;
		},
	};
}

function sessionContext(): ExtensionToolContext {
	const base = fakeExtensionContext();
	return {
		...base,
		sessionManager: {
			...base.sessionManager,
			getSessionId: () => "test-session-7546",
			getSessionFile: () => undefined,
		},
	};
}

describe("codemode reload shutdown recovery (K6, #7546)", () => {
	it("rebuilds runtime on first eval and reset:true after session_shutdown(reload) without session_start", async () => {
		const pi = new FakePi();
		const created: Array<ReturnType<typeof makeManager>> = [];
		senpiCodemode(pi, {
			createSessionManager: () => {
				const mgr = makeManager();
				created.push(mgr);
				return mgr;
			},
		});

		const ctx = sessionContext();
		await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(created).toHaveLength(1);

		const before = await pi.registeredTool?.execute(
			"c1",
			{ language: "js", code: "40 + 2", summary: "before reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(before?.content[0]?.type === "text" ? before.content[0].text : "").toContain("42");

		const staleTool = pi.registeredTool;
		await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		expect(created[0]?.isDisposed()).toBe(true);

		const eventsBeforeRecovery = pi.emittedEvents.length;
		const after = await staleTool?.execute(
			"c2",
			{ language: "js", code: "40 + 2", summary: "after incomplete reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(after?.content[0]?.type === "text" ? after.content[0].text : "").toContain("42");
		expect(created).toHaveLength(2);
		expect(pi.emittedEvents.slice(eventsBeforeRecovery).some((entry) => entry.channel === EVAL_EXECUTION_EVENT)).toBe(
			true,
		);

		const listAfterRecovery = await pi.registeredTool?.execute(
			"list-after-recovery",
			{ action: "list" },
			undefined,
			undefined,
			ctx,
		);
		expect(listAfterRecovery?.content[0]?.type === "text" ? listAfterRecovery.content[0].text : "").toContain("c2");

		const secondViaStaleTool = await staleTool?.execute(
			"c2b",
			{ language: "js", code: "40 + 2", summary: "second call through stale ref" },
			undefined,
			undefined,
			ctx,
		);
		expect(secondViaStaleTool?.content[0]?.type === "text" ? secondViaStaleTool.content[0].text : "").toContain("42");
		const listAfterSecond = await pi.registeredTool?.execute(
			"list-after-second",
			{ action: "list" },
			undefined,
			undefined,
			ctx,
		);
		expect(listAfterSecond?.content[0]?.type === "text" ? listAfterSecond.content[0].text : "").toContain("c2b");

		await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		const afterReset = await staleTool?.execute(
			"c3",
			{ language: "js", code: "40 + 2", reset: true, summary: "reset after incomplete reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(afterReset?.content[0]?.type === "text" ? afterReset.content[0].text : "").toContain("42");
		expect(created).toHaveLength(3);
	});

	for (const reason of ["quit", "new", "resume", "fork", undefined] as const) {
		it(`keeps runtime disposed on terminal session_shutdown (reason=${String(reason)})`, async () => {
			const pi = new FakePi();
			let createCount = 0;
			senpiCodemode(pi, {
				createSessionManager: () => {
					createCount += 1;
					return makeManager();
				},
			});

			const ctx = sessionContext();
			await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
			await emit(
				pi,
				"session_shutdown",
				reason === undefined ? { type: "session_shutdown" } : { type: "session_shutdown", reason },
				ctx,
			);

			await expect(
				pi.registeredTool?.execute(
					"c-dead",
					{ language: "js", code: "1", summary: "after terminal shutdown" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toMatchObject({ name: "CodemodeSessionDisposedError" });
			expect(createCount).toBe(1);
		});
	}
});
