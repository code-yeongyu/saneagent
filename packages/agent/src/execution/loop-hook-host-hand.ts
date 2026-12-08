import type { JsonValue } from "@earendil-works/pi-ai";
import type { Transport, TransportFrame } from "../transport/transport.ts";
import {
	decodeLoopHookMessage,
	encodeLoopHookMessage,
	type LoopHookCall,
	type LoopHookMessage,
} from "./loop-hook-host-protocol.ts";

/**
 * Runs the user's hooks for one loop event on this machine and returns what they produced. `signal` aborts when the loop
 * host cancels the call (its caller stopped waiting).
 */
export type LoopHookRunner = (event: string, payload: JsonValue, signal: AbortSignal) => Promise<JsonValue>;

/** The points of one hook call on the hand, in order; a kill-point probe may stop the process at any of them. */
export type LoopHookPoint = "received" | "started" | "ran" | "replied";

export interface LoopHookHandOptions {
	/**
	 * The user machine's end of the link to the loop host. It must outlive this process (the machine's long-lived link
	 * endpoint): a `started` still unacknowledged when the endpoint dies is lost, and the loop host then sends the call
	 * again to the replacement process, which runs the hooks a second time.
	 */
	readonly transport: Transport;
	readonly lane: string;
	readonly run: LoopHookRunner;
	/** This process's identity; a new one per process start. */
	readonly instance?: string;
	/** Test-only probe: throwing here stops this process at that point, as a kill does. */
	readonly onPoint?: (point: LoopHookPoint, callId: string) => void;
	readonly onFault?: (error: unknown) => void;
}

export interface LoopHookHand {
	/** Resolves once this process announced itself to the loop host. */
	readonly ready: Promise<void>;
	close(): void;
}

/**
 * The user machine's side of the loop-hook link (S33): runs each hook call once per process and answers a repeated call
 * from its stored answer. It announces itself first, and says `started` before any hook runs, so the loop host can tell
 * a call this process never began (safe to send again) from one it may have run (never sent again).
 */
export function serveLoopHooks(options: LoopHookHandOptions): LoopHookHand {
	const { transport, lane } = options;
	const instance = options.instance ?? crypto.randomUUID();
	const answers = new Map<string, LoopHookMessage | undefined>();
	/** The calls whose hooks are running, by ID, so a cancel reaches them. */
	const running = new Map<string, AbortController>();
	let dead = false;

	const send = (message: LoopHookMessage): Promise<void> => transport.send(lane, encodeLoopHookMessage(message));
	const point = (at: LoopHookPoint, callId: string): void => {
		if (dead) throw new Error("this hand process was stopped");
		try {
			options.onPoint?.(at, callId);
		} catch (error) {
			dead = true;
			throw error;
		}
	};

	const serve = async (call: LoopHookCall): Promise<void> => {
		if (answers.has(call.callId)) {
			// A repeat of a call this process started and has not answered (a fresh loop host joining it by its durable key)
			// is told it was started, so that host never sends it again to a replacement process (senpi#6032 review).
			await send(answers.get(call.callId) ?? { kind: "hook.started", callId: call.callId, instance });
			return;
		}
		point("received", call.callId);
		answers.set(call.callId, undefined);
		// Registered before the first await: a cancel the lane delivers right behind its call finds it.
		const controller = new AbortController();
		running.set(call.callId, controller);
		try {
			await send({ kind: "hook.started", callId: call.callId, instance });
			point("started", call.callId);
			let answer: LoopHookMessage;
			try {
				const result = await options.run(call.event, call.payload, controller.signal);
				answer = { kind: "hook.reply", callId: call.callId, result };
			} catch (error) {
				answer = {
					kind: "hook.failed",
					callId: call.callId,
					error: error instanceof Error ? error.message : String(error),
				};
			}
			point("ran", call.callId);
			answers.set(call.callId, answer);
			await send(answer);
			point("replied", call.callId);
		} finally {
			running.delete(call.callId);
		}
	};

	transport.onFrame((frame: TransportFrame) => {
		if (dead) return;
		const message = decodeLoopHookMessage(frame.payload);
		if (message?.kind === "hook.cancel") {
			running.get(message.callId)?.abort();
			return;
		}
		if (message?.kind !== "hook.call") return;
		// Not awaited: the transport holds a lane until its handler settles, and the call's cancel follows it on the lane.
		serve(message).catch((error: unknown) => options.onFault?.(error));
	});

	return {
		ready: send({ kind: "hook.hello", instance }),
		close() {
			dead = true;
		},
	};
}
