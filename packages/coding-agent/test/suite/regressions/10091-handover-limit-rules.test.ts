/**
 * omo#10091 (security review R1, R2, R3):
 * - R2: `HANDOVER_LIMIT_RULE` is exhaustive over `RpcMethodType` (matching `RPC_METHOD_CLASS`),
 *   classifies `navigate_tree` and message edits on `summarize`, and fails closed on unknown or throwing inputs.
 * - R1: `HostCoreGate` holds follow-ups before announcing the limit, admits input into running sessions,
 *   mints a host `clientMessageId` for id-less `follow_up`/`prompt`, and refuses idle/unreadable sessions.
 * - R3: `sessionWork` and `holdsRunningWork` treat unreadable session activity as running work (keeping
 *   the host under the stuck cap while refusing new input at the gate).
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { HOST_MINTED_ID_PREFIX } from "../../../src/modes/rpc/client-admission-record.ts";
import { HostCoreGate } from "../../../src/modes/rpc/host-core-gate.ts";
import { IDLE_HANDOVER_WAIT_LIMIT_MS } from "../../../src/modes/rpc/host-handover-drain-limit.ts";
import { classifyHandoverLimit, HANDOVER_LIMIT_RULE } from "../../../src/modes/rpc/host-handover-limit-rule.ts";
import type { HandoverOutcome, IdleHandoverRequest } from "../../../src/modes/rpc/host-idle-handover.ts";
import { RPC_METHOD_CLASS, type RpcMethodType } from "../../../src/modes/rpc/method-classes.ts";
import type { RpcCommand, RpcResponse } from "../../../src/modes/rpc/rpc-types.ts";
import { holdsRunningWork, type SessionWorkState, sessionWork } from "../../../src/modes/rpc/session-drain.ts";
import type { RpcSessionEntry, RpcSessionRegistry } from "../../../src/modes/rpc/session-registry.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-r123",
	ifInstanceId: "instance-r123",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};

const COMPLETED: HandoverOutcome = {
	ok: true,
	successor: { pid: 2, instanceId: "instance-next", generation: 1, runtimeBuildId: "sha256:new" },
};

describe("omo#10091 R2: exhaustive handover-limit rule table", () => {
	it("covers every RpcMethodType with exact key parity against RPC_METHOD_CLASS", () => {
		expectTypeOf<keyof typeof HANDOVER_LIMIT_RULE>().toEqualTypeOf<RpcMethodType>();
		expect(Object.keys(HANDOVER_LIMIT_RULE).sort()).toEqual(Object.keys(RPC_METHOD_CLASS).sort());
	});

	it("classifies explicit refuse, running_session, summarize-gated, and fail-closed cases", () => {
		for (const type of [
			"resume_for_run",
			"resume_session",
			"continue_from_leaf",
			"extension_request",
			"reload",
			"bash",
			"compact",
			"switch_session",
			"import_jsonl",
		]) {
			expect(classifyHandoverLimit({ type })).toBe("refuse");
		}
		for (const type of ["prompt", "steer", "follow_up", "send_custom_message", "wake", "admit_external_message"]) {
			expect(classifyHandoverLimit({ type })).toBe("running_session");
		}
		for (const type of ["navigate_tree", "edit_user_message", "edit_assistant_message"]) {
			expect(classifyHandoverLimit({ type, summarize: true })).toBe("refuse");
			expect(classifyHandoverLimit({ type, summarize: false })).toBe("admit");
			expect(classifyHandoverLimit({ type })).toBe("admit");
		}
		// Fail closed on non-objects, unknown types, inherited Object.prototype keys, and throwing getters.
		expect(classifyHandoverLimit(null)).toBe("refuse");
		expect(classifyHandoverLimit(undefined)).toBe("refuse");
		expect(classifyHandoverLimit("prompt")).toBe("refuse");
		expect(classifyHandoverLimit([])).toBe("refuse");
		expect(classifyHandoverLimit({ type: "future_unknown_command" })).toBe("refuse");
		expect(classifyHandoverLimit({ type: "toString" })).toBe("refuse");
		expect(classifyHandoverLimit({ type: "constructor" })).toBe("refuse");
		const throwingSummarize = {
			type: "navigate_tree",
			get summarize(): boolean {
				throw new Error("hostile getter");
			},
		};
		expect(classifyHandoverLimit(throwingSummarize)).toBe("refuse");
		const throwingType = {
			get type(): string {
				throw new Error("hostile type");
			},
		};
		expect(classifyHandoverLimit(throwingType)).toBe("refuse");
	});
});

describe("omo#10091 R1: HostCoreGate past the handover limit", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("holds follow-ups before announcing the limit, mints ids for follow_up/prompt, and refuses idle/unreadable", async () => {
		const order: string[] = [];
		const routed: RpcCommand[] = [];
		const states = new Map<string, SessionWorkState>([
			["s-running", "running"],
			["s-idle", "idle"],
			["s-broken", "unreadable"],
		]);
		const gate = new HostCoreGate(
			async (command): Promise<RpcResponse> => {
				routed.push(command);
				return {
					...(command.id === undefined ? {} : { id: command.id }),
					type: "response",
					command: command.type,
					success: true,
				} as RpcResponse;
			},
			{
				sessionWork: (sessionId) => (sessionId === undefined ? "idle" : (states.get(sessionId) ?? "idle")),
				holdFollowUpsForHandover: () => {
					order.push("hold");
				},
				handover: {
					identity: () => ({ instanceId: "instance-r123", generation: 0, runtimeBuildId: "sha256:old" }),
					perform: () => Promise.resolve(COMPLETED),
					liveWork: () => true,
					onDrainLimit: () => {
						order.push("announce");
					},
				},
			},
		);

		const handover = gate.handover;
		if (handover === undefined) throw new Error("expected handover");
		await handover.begin(REQUEST);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS);
		expect(order).toEqual(["hold", "announce"]);

		// Admitted on running session; id-less follow_up and prompt receive a host-minted clientMessageId.
		const followUp = await gate.dispatch({
			id: "fu-1",
			type: "follow_up",
			sessionId: "s-running",
			message: "after limit",
		} as RpcCommand);
		expect(followUp).toMatchObject({ success: true, command: "follow_up" });
		const routedFollowUp = routed.at(-1) as { clientMessageId?: string };
		expect(routedFollowUp.clientMessageId?.startsWith(HOST_MINTED_ID_PREFIX)).toBe(true);

		const prompt = await gate.dispatch({
			id: "p-1",
			type: "prompt",
			sessionId: "s-running",
			message: "queued prompt",
			streamingBehavior: "followUp",
		} as RpcCommand);
		expect(prompt).toMatchObject({ success: true, command: "prompt" });
		const routedPrompt = routed.at(-1) as { clientMessageId?: string };
		expect(routedPrompt.clientMessageId?.startsWith(HOST_MINTED_ID_PREFIX)).toBe(true);

		// Explicit clientMessageId is preserved unchanged.
		await gate.dispatch({
			id: "fu-2",
			type: "follow_up",
			sessionId: "s-running",
			message: "with id",
			clientMessageId: "client-id-123",
		} as RpcCommand);
		expect((routed.at(-1) as { clientMessageId?: string }).clientMessageId).toBe("client-id-123");

		// Steer and wake admitted on running session.
		expect(
			await gate.dispatch({ id: "st-1", type: "steer", sessionId: "s-running", message: "steer now" } as RpcCommand),
		).toMatchObject({ success: true });
		expect(await gate.dispatch({ id: "wk-1", type: "wake", sessionId: "s-running" } as RpcCommand)).toMatchObject({
			success: true,
		});

		// Idle, unknown, and unreadable sessions are refused.
		for (const sessionId of ["s-idle", "s-broken", "s-missing"]) {
			expect(
				await gate.dispatch({ id: `ref-${sessionId}`, type: "follow_up", sessionId, message: "no" } as RpcCommand),
			).toMatchObject({
				success: false,
				error: "host_draining",
				errorData: { reason: "handover_limit" },
			});
		}

		// Refused commands and summarizing edits are refused even on a running session.
		expect(
			await gate.dispatch({
				id: "nav-sum",
				type: "navigate_tree",
				sessionId: "s-running",
				targetId: "e1",
				summarize: true,
			} as RpcCommand),
		).toMatchObject({ success: false, error: "host_draining", errorData: { reason: "handover_limit" } });
		expect(
			await gate.dispatch({
				id: "nav-plain",
				type: "navigate_tree",
				sessionId: "s-running",
				targetId: "e1",
				summarize: false,
			} as RpcCommand),
		).toMatchObject({ success: true });

		handover.dispose();
	});
});

describe("omo#10091 R3: unreadable activity counts as running work", () => {
	it("returns unreadable from sessionWork, logs the error, and makes holdsRunningWork return true", () => {
		const throwingEntry = {
			runtime: {
				session: {
					get activitySnapshot() {
						throw new Error("corrupt activity");
					},
				},
			},
		} as unknown as RpcSessionEntry;
		const registry: Pick<RpcSessionRegistry, "list" | "peek"> = {
			list: () => [{ sessionId: "s-bad", status: "open" }] as ReturnType<RpcSessionRegistry["list"]>,
			peek: (id) => (id === "s-bad" ? throwingEntry : undefined),
		};
		const logged: Array<{ id: string; cause: unknown }> = [];
		const onUnreadable = (id: string, cause: unknown) => {
			logged.push({ id, cause });
		};

		expect(sessionWork(registry, "s-bad", onUnreadable)).toBe("unreadable");
		expect(logged).toHaveLength(1);
		expect(logged[0]?.id).toBe("s-bad");
		expect(holdsRunningWork(registry, onUnreadable)).toBe(true);
		expect(logged).toHaveLength(2);
	});
});
