import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import type { HandEpochFence } from "./remote-epoch.ts";
import type { Transport, TransportFrame } from "../transport/transport.ts";
import {
	decodeLoopHookMessage,
	encodeLoopHookMessage,
	type LoopHookCall,
	type LoopHookFailed,
	type LoopHookMessage,
	type LoopHookRefused,
	type LoopHookReply,
} from "./loop-hook-host-protocol.ts";

/**
 * Runs the user's hooks for one loop event on this machine and returns what they produced. `signal` aborts when the loop
 * host cancels the call (its caller stopped waiting).
 */
export type LoopHookRunner = (event: string, payload: JsonValue, signal: AbortSignal) => Promise<JsonValue>;

/** The points of one hook call on the hand, in order; a kill-point probe may stop the process at any of them. */
export type LoopHookPoint = "received" | "started" | "ran" | "replied";

/** What the hand knows of one call it admitted: who presented it, which process started it, and its answer once run. */
export interface LoopHookRecord {
	readonly sender: string;
	readonly starter: string;
	readonly answer?: LoopHookReply | LoopHookFailed;
}

export interface LoopHookHandOptions {
	/**
	 * The user machine's end of the link to the loop host. It must outlive this process (the machine's long-lived link
	 * endpoint): a `started` still unacknowledged when the endpoint dies is lost, and the loop host then sends the call
	 * again to the replacement process, which runs the hooks a second time.
	 */
	readonly transport: Transport;
	readonly lane: string;
	readonly run: LoopHookRunner;
	/**
	 * The hand's epoch fence (S35) and the authenticated sender of this link (senpi#5916): an epoch-bearing call runs only
	 * while the tool scope its payload names has a floor and the fence admits the call's epoch from that sender.
	 */
	readonly fence?: HandEpochFence;
	readonly sender?: string;
	/** The scope's current owner (the embedder's placement record): it may read any known call's answer (senpi#5916). */
	readonly ownerOf?: (scope: string) => string | undefined;
	/** Where call records live; one that outlives the process lets a replacement answer `hook.restarted`. Default: per process. */
	readonly records?: Map<string, LoopHookRecord>;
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
const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function scopeOf(call: LoopHookCall): string | undefined {
	const scope = isJsonObject(call.payload) ? call.payload.scope : undefined;
	return isJsonObject(scope) && typeof scope.id === "string" ? scope.id : undefined;
}

export function serveLoopHooks(options: LoopHookHandOptions): LoopHookHand {
	const { transport, lane } = options;
	const instance = options.instance ?? crypto.randomUUID();
	const records = options.records ?? new Map<string, LoopHookRecord>();
	const sender = options.sender ?? "";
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

	/** The fence's verdict on a call; a fenced hand refuses a call without an epoch: an absent epoch never skips it. */
	const fenceRefusal = (call: LoopHookCall): LoopHookRefused | undefined => {
		const { fence } = options;
		const { callId, epoch } = call;
		if (fence === undefined) return undefined;
		if (epoch === undefined) return { kind: "hook.refused", callId, reason: "epoch_missing" };
		const scopeId = scopeOf(call);
		const floor = scopeId === undefined ? undefined : fence.floorOf(scopeId);
		if (scopeId === undefined || floor === undefined)
			return { kind: "hook.refused", callId, reason: "floor_missing", epoch };
		if (!fence.admits(scopeId, epoch, sender))
			return { kind: "hook.refused", callId, reason: "epoch_fenced", epoch, floor };
		return undefined;
	};

	/** The id is known to another sender; it names the call's epoch and the floor when the hand has a fence to read. */
	const takenRefusal = (call: LoopHookCall): LoopHookRefused => {
		const { callId, epoch } = call;
		const scopeId = scopeOf(call);
		const floor = scopeId === undefined ? undefined : options.fence?.floorOf(scopeId);
		return epoch === undefined || floor === undefined
			? { kind: "hook.refused", callId, reason: "callId_taken" }
			: { kind: "hook.refused", callId, reason: "callId_taken", epoch, floor };
	};

	const replay = async (record: LoopHookRecord, callId: string): Promise<void> => {
		if (record.answer !== undefined) await send(record.answer);
		else if (record.starter !== instance) await send({ kind: "hook.restarted", callId, instance });
		// A repeat of a call this process started and has not answered (a fresh loop host joining it by its durable key)
		// is told it was started, so that host never sends it again to a replacement process (senpi#6032 review).
		else await send({ kind: "hook.started", callId, instance });
	};

	// A known call is replayed before the floor check, so a re-send after a floor rise still gets its answer, but only to
	// the sender that presented it or the scope's owner, and on a fenced hand only with an epoch. Anyone else is refused
	// (the fence's reason, else callId_taken) and is never answered from the record.
	const serveKnown = async (call: LoopHookCall, record: LoopHookRecord): Promise<void> => {
		if (options.fence !== undefined && call.epoch === undefined)
			return send({ kind: "hook.refused", callId: call.callId, reason: "epoch_missing" });
		const scopeId = scopeOf(call);
		const owner = scopeId === undefined ? undefined : options.ownerOf?.(scopeId);
		if (record.sender === sender || owner === sender) return replay(record, call.callId);
		return send(fenceRefusal(call) ?? takenRefusal(call));
	};

	const serve = async (call: LoopHookCall): Promise<void> => {
		const known = records.get(call.callId);
		if (known !== undefined) return serveKnown(call, known);
		const refused = fenceRefusal(call);
		if (refused !== undefined) return send(refused);
		point("received", call.callId);
		const record: LoopHookRecord = { sender, starter: instance };
		records.set(call.callId, record);
		// Registered before the first await: a cancel the lane delivers right behind its call finds it.
		const controller = new AbortController();
		running.set(call.callId, controller);
		try {
			await send({ kind: "hook.started", callId: call.callId, instance });
			point("started", call.callId);
			let answer: LoopHookReply | LoopHookFailed;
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
			records.set(call.callId, { ...record, answer });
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
