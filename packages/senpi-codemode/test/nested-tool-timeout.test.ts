import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostToKernelMessage } from "../src/bridge/protocol.ts";
import { defaultCodemodeSettings } from "../src/config/settings.ts";
import { routeBridgeToolCall } from "../src/extension/bridge-tool-call.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EvalKernel, EvalKernelResult } from "../src/tool/types.ts";
import { FakeKernel, FakeManager, fakeExtensionContext } from "./eval/fakes.ts";

class ControlledToolCallKernel extends FakeKernel {
	readonly replies: Array<Extract<HostToKernelMessage, { type: "tool-reply" }>> = [];
	readonly #args: Record<string, unknown>;
	#resolveRun: ((result: EvalKernelResult) => void) | undefined;

	constructor(args: Record<string, unknown>) {
		super([]);
		this.#args = args;
	}

	override run(request: Parameters<EvalKernel["run"]>[0]): Promise<EvalKernelResult> {
		request.onStarted?.();
		request.onMessage?.({ type: "status", event: { op: "timeout-pause", id: "pause-1" } });
		request.onMessage?.({
			type: "tool-call",
			callId: "call-1",
			toolName: "never_tool",
			args: this.#args,
		});
		return new Promise<EvalKernelResult>((resolve) => {
			this.#resolveRun = resolve;
		});
	}

	override deliverToolReply(reply: Extract<HostToKernelMessage, { type: "tool-reply" }>): void {
		this.replies.push(reply);
		if (reply.ok) {
			this.#resolveRun?.({
				type: "result",
				cellId: "cell-k5",
				ok: true,
				valueRepr: JSON.stringify(reply.value),
				durationMs: 1,
			});
			return;
		}
		this.#resolveRun?.({
			type: "result",
			cellId: "cell-k5",
			ok: false,
			error: reply.error,
			durationMs: 1,
		});
	}

	override async interrupt(reason?: string) {
		this.#resolveRun?.({
			type: "result",
			cellId: "cell-k5",
			ok: false,
			error: { name: "AbortError", message: reason ?? "interrupted" },
			durationMs: 1,
		});
		return await super.interrupt(reason);
	}
}

describe("nested host tool call deadlines and foreground detach (K5, #6189)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("rejects a never-settling nested tool.x({ timeout: 2 }) within 3s with a typed timeout and aborts its signal", async () => {
		vi.useFakeTimers();
		let capturedSignal: AbortSignal | undefined;
		let zombieUpdate:
			| ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void)
			| undefined;
		const kernel = new ControlledToolCallKernel({ timeout: 2 });
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			foregroundWindowSeconds: 60,
			executeTool: (_name, _args, options) => {
				capturedSignal = options?.signal;
				zombieUpdate = options?.onUpdate;
				return new Promise(() => {});
			},
		});

		const evalPromise = tool.execute(
			"cell-k5",
			{ language: "js", code: "await tool.never_tool({ timeout: 2 })", summary: "never tool", on_timeout: "detach" },
			undefined,
			undefined,
			fakeExtensionContext(),
		);

		await vi.advanceTimersByTimeAsync(1_999);
		expect(kernel.replies).toHaveLength(0);
		expect(capturedSignal?.aborted).toBe(false);

		await vi.advanceTimersByTimeAsync(501);
		expect(capturedSignal?.aborted).toBe(true);
		expect(kernel.replies).toHaveLength(1);
		const evalResult = await evalPromise;
		zombieUpdate?.({ content: [{ type: "text", text: "late-js-zombie" }], details: {} });
		const reply = kernel.replies[0];
		expect(reply?.ok).toBe(false);
		if (reply && !reply.ok) {
			expect(reply.error.code).toBe("nested_tool_timeout");
			expect(reply.error.message).toContain("never_tool");
			expect(reply.error.message).toContain("timed out");
		}
		expect(evalResult.details.isError).toBe(true);
	});

	it("still detaches at the 60s foreground window while a longer nested tool call is in flight, then times it out at its deadline", async () => {
		vi.useFakeTimers();
		let capturedSignal: AbortSignal | undefined;
		const kernel = new ControlledToolCallKernel({ timeout: 120 });
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			foregroundWindowSeconds: 60,
			executeTool: (_name, _args, options) => {
				capturedSignal = options?.signal;
				return new Promise(() => {});
			},
		});

		let settled = false;
		const evalPromise = tool
			.execute(
				"cell-k5-detach",
				{
					language: "js",
					code: "await tool.never_tool({ timeout: 120 })",
					summary: "long nested tool",
					on_timeout: "detach",
				},
				undefined,
				undefined,
				fakeExtensionContext(),
			)
			.then((res) => {
				settled = true;
				return res;
			});

		await vi.advanceTimersByTimeAsync(59_999);
		expect(settled).toBe(false);
		expect(kernel.replies).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(1);
		const detachedResult = await evalPromise;
		expect(settled).toBe(true);
		expect(detachedResult.content[0]?.type === "text" ? detachedResult.content[0].text : "").toContain(
			"detached and is running",
		);
		expect(capturedSignal?.aborted).toBe(false);
		expect(kernel.replies).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(60_500);
		expect(capturedSignal?.aborted).toBe(true);
		expect(kernel.replies).toHaveLength(1);
		expect(kernel.replies[0]?.ok).toBe(false);
		if (kernel.replies[0] && !kernel.replies[0].ok) {
			expect(kernel.replies[0].error.code).toBe("nested_tool_timeout");
		}
	});

	it("enforces both explicit timeout and default safety deadline on subprocess routeBridgeToolCall", async () => {
		vi.useFakeTimers();
		let signalExplicit: AbortSignal | undefined;
		const explicitCall = routeBridgeToolCall(
			{
				executeTool: (_name, _args, options) => {
					signalExplicit = options?.signal;
					return new Promise(() => {});
				},
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "never_tool",
				args: { timeout: 2 },
				callId: "py-call-1",
				signal: new AbortController().signal,
			},
		);
		let explicitSettled = false;
		let explicitError: unknown;
		void explicitCall.catch((error: unknown) => {
			explicitSettled = true;
			explicitError = error;
		});
		await vi.advanceTimersByTimeAsync(2_000);
		expect(explicitSettled).toBe(false);
		await vi.advanceTimersByTimeAsync(500);
		expect(explicitSettled).toBe(true);
		expect(signalExplicit?.aborted).toBe(true);
		expect(explicitError).toMatchObject({ name: "NestedToolTimeoutError", code: "nested_tool_timeout" });

		let signalDefault: AbortSignal | undefined;
		const defaultCall = routeBridgeToolCall(
			{
				executeTool: (_name, _args, options) => {
					signalDefault = options?.signal;
					return new Promise(() => {});
				},
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "never_tool",
				args: {},
				callId: "py-call-2",
				signal: new AbortController().signal,
			},
		);
		let defaultSettled = false;
		let defaultError: unknown;
		void defaultCall.catch((error: unknown) => {
			defaultSettled = true;
			defaultError = error;
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(defaultSettled).toBe(false);
		expect(signalDefault?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1_740_000);
		expect(defaultSettled).toBe(true);
		expect(signalDefault?.aborted).toBe(true);
		expect(defaultError).toMatchObject({ name: "NestedToolTimeoutError", code: "nested_tool_timeout" });
	});

	it("drops nested updates a subprocess routeBridgeToolCall receives after its deadline settled it", async () => {
		vi.useFakeTimers();
		const forwarded: string[] = [];
		let zombieUpdate:
			| ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void)
			| undefined;
		const call = routeBridgeToolCall(
			{
				executeTool: (_name, _args, options) => {
					zombieUpdate = options?.onUpdate;
					return new Promise(() => {});
				},
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "never_tool",
				args: { timeout: 2 },
				callId: "py-call-zombie",
				signal: new AbortController().signal,
			},
			undefined,
			{
				nestedToolUpdate: (callId) => forwarded.push(callId),
				nestedToolSettled: () => {},
			},
		);
		const settled = call.catch((error: unknown) => error);
		zombieUpdate?.({ content: [{ type: "text", text: "live" }], details: {} });
		await vi.advanceTimersByTimeAsync(2_500);
		expect(await settled).toMatchObject({ code: "nested_tool_timeout" });
		zombieUpdate?.({ content: [{ type: "text", text: "late-py-zombie" }], details: {} });
		expect(forwarded).toEqual(["py-call-zombie"]);
	});

	it("clamps oversized timeouts without 32-bit overflow and honors cooperative grace buffers for grep, bash, and monitor", async () => {
		vi.useFakeTimers();

		const hugeTimeoutResult = routeBridgeToolCall(
			{
				executeTool: () =>
					new Promise((resolve) => {
						setTimeout(() => resolve({ content: [{ type: "text", text: "huge-ok" }], details: {} }), 50);
					}),
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "webfetch",
				args: { timeout: 9_999_999 },
				callId: "py-call-huge",
				signal: new AbortController().signal,
			},
		);
		await vi.advanceTimersByTimeAsync(50);
		await expect(hugeTimeoutResult).resolves.toMatchObject({ text: "huge-ok" });

		const cooperativeGrep = routeBridgeToolCall(
			{
				executeTool: () =>
					new Promise((resolve) => {
						setTimeout(
							() => resolve({ content: [{ type: "text", text: "partial-matches" }], details: {} }),
							2_000,
						);
					}),
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "grep",
				args: { timeoutMs: 2_000 },
				callId: "py-call-grep",
				signal: new AbortController().signal,
			},
		);
		await vi.advanceTimersByTimeAsync(2_000);
		await expect(cooperativeGrep).resolves.toMatchObject({ text: "partial-matches" });

		const cooperativeBash = routeBridgeToolCall(
			{
				executeTool: () =>
					new Promise((resolve) => {
						setTimeout(() => resolve({ content: [{ type: "text", text: "bash-flushed" }], details: {} }), 7_000);
					}),
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "bash",
				args: { command: "slow", timeout: 2 },
				callId: "py-call-bash",
				signal: new AbortController().signal,
			},
		);
		await vi.advanceTimersByTimeAsync(7_000);
		await expect(cooperativeBash).resolves.toMatchObject({ text: "bash-flushed" });

		const tinyMonitor = routeBridgeToolCall(
			{
				executeTool: () =>
					new Promise((resolve) => {
						setTimeout(() => resolve({ content: [{ type: "text", text: "mon-ok" }], details: {} }), 50);
					}),
				settings: defaultCodemodeSettings,
			},
			{
				toolName: "monitor",
				args: { command: "true", timeout_ms: 1 },
				callId: "py-call-mon",
				signal: new AbortController().signal,
			},
		);
		await vi.advanceTimersByTimeAsync(50);
		await expect(tinyMonitor).resolves.toMatchObject({ text: "mon-ok" });
	});
});
