import { randomUUID } from "node:crypto";
import type { ExtensionRpcRequestContext } from "../../core/extensions/rpc-context.ts";

/** Private host/worker metadata, never accepted from public command JSON. */
export interface ExtensionOwnerWire {
	readonly ownerId: string;
	readonly bindingGeneration: string;
	readonly retirement: SharedArrayBuffer;
}

/** The identity a targeted output frame carries back; the shared word stays with the host's own gate. */
export type ExtensionOwnerIdentity = Pick<ExtensionOwnerWire, "ownerId" | "bindingGeneration">;

/** Commands whose handlers may run extension effects receive a captured owner; control commands never do. */
export function carriesExtensionOwner(command: object): boolean {
	const type = "type" in command ? String(command.type) : "";
	return type === "extension_request" || type.startsWith("eval_cells.");
}

/**
 * One binding generation, current until its owner rotates it (#4788). A retired generation is never current again: a
 * capture for it is refused, so its gates are forgotten outright instead of being remembered to block a revival.
 */
export class BindingGeneration {
	readonly id = randomUUID();
	private current = true;

	get retired(): boolean {
		return !this.current;
	}

	retire(): void {
		this.current = false;
	}
}

/**
 * Whether a detach notice for `incarnation` (the transport owner that left) reaches `owner` (#4788). A notice that
 * names no incarnation never reaches the transport now registered under the routing id: only a successor can be there.
 */
export function leftWithIncarnation(
	owner: ExtensionOwner,
	incarnation: string | undefined,
	registered: ExtensionTransportOwner | undefined,
): boolean {
	return incarnation === undefined ? owner.wire.ownerId !== registered?.ownerId : owner.wire.ownerId === incarnation;
}

/** One attachment's shared effect gate plus isolate-local cancellation notification. */
export class ExtensionOwner {
	private readonly state: Int32Array;
	private readonly cancellation = new AbortController();
	private onRetire: (() => void) | undefined;
	readonly context: ExtensionRpcRequestContext;
	readonly wire: ExtensionOwnerWire;

	constructor(wire: ExtensionOwnerWire, onRetire?: () => void) {
		this.wire = wire;
		this.onRetire = onRetire;
		this.state = new Int32Array(wire.retirement);
		this.context = Object.freeze({
			ownerId: wire.ownerId,
			disconnectSignal: this.cancellation.signal,
			admit: <T>(dispatch: () => T): T => {
				// The atomic observation is the admission point, not abort-message delivery.
				if (Atomics.load(this.state, 0) !== 0) throw new DOMException("RPC owner retired", "AbortError");
				return dispatch();
			},
		});
	}

	get retired(): boolean {
		return Atomics.load(this.state, 0) !== 0;
	}

	retire(): void {
		Atomics.store(this.state, 0, 1);
		this.cancellation.abort();
		const onRetire = this.onRetire;
		this.onRetire = undefined;
		onRetire?.();
	}
}

/** Minted once per actual transport registration, independently of its reusable routing ID. */
export class ExtensionTransportOwner {
	readonly ownerId = randomUUID();
	private readonly bindings = new Map<string, ExtensionOwner>();
	private closed = false;
	private effectsEnded = false;

	get retired(): boolean {
		return this.closed;
	}

	/**
	 * The live gate for a current generation, minted on first use. A retired gate is forgotten the moment it retires, so
	 * the map holds live gates only (#4788); a capture for a generation that is no longer current is refused.
	 */
	capture(generation: BindingGeneration): ExtensionOwner {
		if (this.closed) throw new DOMException("RPC transport retired", "AbortError");
		if (generation.retired) throw new DOMException("RPC binding generation retired", "AbortError");
		const bindingGeneration = generation.id;
		const existing = this.bindings.get(bindingGeneration);
		if (existing) return existing;
		const owner: ExtensionOwner = new ExtensionOwner(
			{
				ownerId: this.ownerId,
				bindingGeneration,
				retirement: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
			},
			() => {
				if (this.bindings.get(bindingGeneration) === owner) this.bindings.delete(bindingGeneration);
			},
		);
		// After the peer's FIN a gate is born retired, and so is never kept.
		if (this.effectsEnded) owner.retire();
		else this.bindings.set(bindingGeneration, owner);
		return owner;
	}

	/**
	 * The peer sent its FIN (oh-my-openagent#14725): no extension effect is admitted for it any more, and replies tied
	 * to its gates are consumed, as when it closes; replies to its ordinary commands are still delivered.
	 */
	endEffects(): void {
		this.effectsEnded = true;
		for (const owner of [...this.bindings.values()]) owner.retire();
	}

	/** The gate already issued for a generation, without minting one. */
	peek(bindingGeneration: string): ExtensionOwner | undefined {
		return this.closed ? undefined : this.bindings.get(bindingGeneration);
	}

	retire(): void {
		this.closed = true;
		for (const owner of [...this.bindings.values()]) owner.retire();
		this.bindings.clear();
	}
}
