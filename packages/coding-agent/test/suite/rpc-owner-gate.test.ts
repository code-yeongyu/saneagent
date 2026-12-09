import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { BindingGeneration, ExtensionTransportOwner } from "../../src/modes/rpc/extension-owner.ts";
import { SessionConnectionContext } from "../../src/modes/rpc/session-connection-context.ts";
import { WorkerOwnerGates } from "../../src/modes/rpc/session-worker-owners.ts";

const extensionRequest = { type: "extension_request" };

it("forgets every retired binding generation, so a long-lived transport holds only live gates (#4788)", () => {
	const transport = new ExtensionTransportOwner();
	const context = new SessionConnectionContext(() => transport);
	const gates = new WorkerOwnerGates();
	const generations: string[] = [];
	for (let cycle = 0; cycle < 100; cycle++) {
		const wire = context.run("client", () => gates.capture(context, "client", extensionRequest));
		if (wire) generations.push(wire.bindingGeneration);
		gates.detach(context, "client", transport.ownerId);
	}
	expect(generations).toHaveLength(100);
	expect(generations.filter((generation) => transport.peek(generation) !== undefined)).toEqual([]);
});

it("retires only the incarnation a late detach notice names, never the successor on a reused routing id (#4788)", () => {
	const first = new ExtensionTransportOwner();
	const successor = new ExtensionTransportOwner();
	let registered = first;
	const context = new SessionConnectionContext(() => registered);
	const gates = new WorkerOwnerGates();
	const stale = context.run("client", () => gates.capture(context, "client", extensionRequest));
	// Given: the first transport closed and the routing id now names its successor, which captured its own gate.
	first.retire();
	registered = successor;
	const live = context.run("client", () => gates.capture(context, "client", extensionRequest));
	// When: the first incarnation's detach notice arrives late.
	const retired = gates.detach(context, "client", first.ownerId);
	// Then: only the gate that incarnation held is retired.
	expect(retired.map((identity) => identity.ownerId)).toEqual([stale?.ownerId]);
	expect(live && successor.peek(live.bindingGeneration)?.retired).toBe(false);
	expect(gates.detach(context, "client", successor.ownerId).map((identity) => identity.ownerId)).toEqual([
		successor.ownerId,
	]);
});

it("makes retirement visible across isolates before the detach message arrives", async () => {
	const transport = new ExtensionTransportOwner();
	const owner = transport.capture(new BindingGeneration());
	const worker = new Worker(new URL("./rpc-owner-gate.worker.mjs", import.meta.url), {
		execArgv: ["--import", "tsx"],
		workerData: owner.wire,
	});
	try {
		await once(worker, "message", { signal: AbortSignal.timeout(30_000) });
		// Given: a real worker holds the captured capability; no detach message was sent.
		transport.retire();
		const result = once(worker, "message", { signal: AbortSignal.timeout(30_000) });
		worker.postMessage("dispatch");
		// Then: the shared gate prevents dispatch even though the local signal is not yet aborted.
		expect((await result)[0]).toEqual({
			type: "result",
			dispatched: 0,
			aborted: false,
			error: "AbortError",
		});
		const detached = once(worker, "message", { signal: AbortSignal.timeout(30_000) });
		worker.postMessage("detach");
		expect((await detached)[0]).toEqual({ type: "detached", aborted: true });
	} finally {
		await worker.terminate();
	}
}, 60_000);

it("keeps distinct binding gates while preserving the transport incarnation", () => {
	const transport = new ExtensionTransportOwner();
	const generationA = new BindingGeneration();
	const generationB = new BindingGeneration();
	const a = transport.capture(generationA);
	const b = transport.capture(generationB);
	expect(a.context.ownerId).toBe(b.context.ownerId);
	expect(transport.capture(generationA)).toBe(a);
	// When: generation A is rotated away and its gate retired.
	generationA.retire();
	a.retire();
	expect(() => a.context.admit(() => 1)).toThrow();
	expect(b.context.admit(() => 2)).toBe(2);
	// Then: the transport forgot the gate, and a capture for the non-current generation is refused, not revived.
	expect(transport.peek(a.wire.bindingGeneration)).toBeUndefined();
	expect(() => transport.capture(generationA)).toThrow("RPC binding generation retired");
	transport.retire();
	expect(() => b.context.admit(() => 4)).toThrow();
	expect(() => transport.capture(new BindingGeneration())).toThrow();
});
