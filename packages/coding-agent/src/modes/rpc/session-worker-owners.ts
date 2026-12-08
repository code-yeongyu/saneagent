import {
	BindingGeneration,
	carriesExtensionOwner,
	ExtensionOwner,
	type ExtensionOwnerIdentity,
	type ExtensionOwnerWire,
	leftWithIncarnation,
} from "./extension-owner.ts";
import type { SessionConnectionContext } from "./session-connection-context.ts";

const identityKey = (identity: ExtensionOwnerIdentity): string =>
	`${identity.ownerId}\u0000${identity.bindingGeneration}`;

/**
 * Host half of a worker binding's extension owners (#4728). Gates are captured at ingress, before the
 * command's first await, and retired atomically before the isolate hears about it.
 */
export class WorkerOwnerGates {
	/** Each connection's current generation; forgotten when the connection leaves (senpi#4788). */
	private readonly generations = new Map<string, BindingGeneration>();
	private readonly issued = new Map<string, Set<ExtensionOwner>>();

	capture(
		context: SessionConnectionContext,
		connection: string | undefined,
		command: object,
	): ExtensionOwnerWire | undefined {
		const transport = context.transport;
		if (connection === undefined || transport === undefined || !carriesExtensionOwner(command)) return undefined;
		let owner = transport.capture(this.generationOf(connection));
		// The isolate retires a generation by replacing its session; the next request opens a new one.
		if (owner.retired) {
			this.forget(connection);
			owner = transport.capture(this.generationOf(connection));
		}
		const owners = this.issued.get(connection) ?? new Set<ExtensionOwner>();
		owners.add(owner);
		this.issued.set(connection, owners);
		return owner.wire;
	}

	/**
	 * `connection` left this session as transport `incarnation` (#4788). Only that incarnation's gates are retired, so
	 * a late notice for a routing string since reused never reaches its successor. A retired gate is forgotten by its
	 * transport, so the connection's generation goes with it: its identity is never issued again.
	 */
	detach(
		context: SessionConnectionContext,
		connection: string,
		incarnation: string | undefined,
	): ExtensionOwnerIdentity[] {
		const owners = this.issued.get(connection);
		if (!owners) return [];
		this.issued.delete(connection);
		const registered = context.transportOf(connection);
		const kept = new Set<ExtensionOwner>();
		const retired: ExtensionOwnerIdentity[] = [];
		for (const owner of owners) {
			if (!owner.retired && !leftWithIncarnation(owner, incarnation, registered)) kept.add(owner);
			else {
				owner.retire();
				retired.push({ ownerId: owner.wire.ownerId, bindingGeneration: owner.wire.bindingGeneration });
			}
		}
		if (kept.size > 0) this.issued.set(connection, kept);
		if (retired.length > 0) this.forget(connection);
		return retired;
	}

	retireAll(): ExtensionOwnerIdentity[] {
		const retired: ExtensionOwnerIdentity[] = [];
		for (const owners of this.issued.values())
			for (const owner of owners) {
				owner.retire();
				retired.push({ ownerId: owner.wire.ownerId, bindingGeneration: owner.wire.bindingGeneration });
			}
		this.issued.clear();
		for (const generation of this.generations.values()) generation.retire();
		this.generations.clear();
		return retired;
	}

	private generationOf(connection: string): BindingGeneration {
		const current = this.generations.get(connection) ?? new BindingGeneration();
		this.generations.set(connection, current);
		return current;
	}

	private forget(connection: string): void {
		this.generations.get(connection)?.retire();
		this.generations.delete(connection);
	}
}

/** Isolate half: one owner object per issued gate, sharing the host's retirement word. */
export class IssuedWorkerOwners {
	private readonly owners = new Map<string, ExtensionOwner>();

	adopt(wire: ExtensionOwnerWire): ExtensionOwner {
		const key = identityKey(wire);
		const existing = this.owners.get(key);
		if (existing) return existing;
		const owner = new ExtensionOwner(wire);
		this.owners.set(key, owner);
		return owner;
	}

	/** Exact identities only: a late notice for one incarnation never reaches another. */
	retire(identities: readonly ExtensionOwnerIdentity[]): void {
		for (const identity of identities) {
			const key = identityKey(identity);
			this.owners.get(key)?.retire();
			this.owners.delete(key);
		}
	}
}
