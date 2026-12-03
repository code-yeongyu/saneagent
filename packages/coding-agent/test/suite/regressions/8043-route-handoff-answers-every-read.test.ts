// senpi#8043 (found as the 1-in-10 senpi#7098 flake, refs #8035): a predecessor that parked a routed session closed the
// successor's route connection while a prompt the successor had just forwarded was in flight, so the successor could
// not tell whether it was applied and refused it with predecessor_delivery_outcome_unknown: the handoff was visible to
// the client. A handoff close now stops reading, answers what it read, then sends `socket_closing {host_handoff}`; a
// request still pending at that record was never read and the successor replays it locally exactly once.
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { reservationFile } from "../../../src/modes/rpc/host-reservations.ts";
import { serializeJsonLine } from "../../../src/modes/rpc/jsonl.ts";
import { closeRouteForHandoff, ROUTE_HANDOFF_CLOSING } from "../../../src/modes/rpc/route-handoff-close.ts";
import {
	answer,
	type Cleanups,
	fakePredecessor,
	type PredecessorHandlers,
	successorWithPredecessorClaim,
	type WireRecord,
} from "../rpc-predecessor-route-support.ts";

const cleanups: Cleanups = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("stops reading before it answers, and writes socket_closing only after every read request is flushed", async () => {
	const steps: string[] = [];
	const answered = Promise.withResolvers<void>();
	const closing = closeRouteForHandoff({
		stopReading: () => steps.push("stop"),
		answered: () => {
			steps.push("await-answers");
			return answered.promise;
		},
		flush: async () => {
			steps.push("flush");
		},
		writeRaw: (chunk) => steps.push(`write ${chunk.trim()}`),
		halfClose: () => steps.push("half-close"),
	});
	await Promise.resolve();
	expect(steps).toEqual(["stop", "await-answers"]);

	answered.resolve();
	await closing;

	expect(steps).toEqual([
		"stop",
		"await-answers",
		"flush",
		`write ${JSON.stringify(ROUTE_HANDOFF_CLOSING)}`,
		"half-close",
	]);
});

it("withholds socket_closing when a read request outlives the grace, so the close stays an unknown outcome", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const writes: string[] = [];
	const closing = closeRouteForHandoff(
		{
			stopReading: () => {},
			answered: () => new Promise<void>(() => {}),
			flush: async () => {},
			writeRaw: (chunk) => writes.push(chunk),
			halfClose: () => writes.push("half-close"),
		},
		1_000,
	);
	await vi.advanceTimersByTimeAsync(1_000);
	await closing;
	vi.useRealTimers();
	expect(writes).toEqual(["half-close"]);
});

type ParkShape = "after answering it" | "before reading it";

/** The predecessor parks `held.jsonl` as the routed prompt arrives: its claim goes, then the handoff close. */
function parksAtPrompt(claim: string, shape: ParkShape): PredecessorHandlers {
	return {
		list_sessions: (stream, request) => answer(stream, request, { sessions: [] }),
		open_session: (stream, request) => answer(stream, request, { sessionId: "upstream-1" }),
		prompt: (stream: Duplex, request: WireRecord) => {
			if (shape === "after answering it") answer(stream, request, {});
			rmSync(claim, { force: true });
			stream.write(serializeJsonLine(ROUTE_HANDOFF_CLOSING));
			stream.end();
		},
	};
}

it.skipIf(process.platform === "win32").each(["after answering it", "before reading it"] as const)(
	"a prompt routed as the predecessor parks %s is applied exactly once and answered success",
	async (shape) => {
		const local: WireRecord[] = [];
		const host = await successorWithPredecessorClaim(cleanups, {
			onLocalCommand: (command) => {
				if (command.type === "prompt") local.push(command);
			},
		});
		await host.predecessorHolds();
		const claim = reservationFile(join(host.daemonDir, "reservations"), host.heldPath);
		await fakePredecessor(cleanups, host, parksAtPrompt(claim, shape));
		const opened = await host.send({ type: "open_session", id: "routed", sessionPath: host.heldPath });
		expect(opened, JSON.stringify(opened)).toMatchObject({ success: true });
		const sessionId = (opened as { data: { sessionId: string } }).data.sessionId;

		const reply = await host.send({ type: "prompt", id: "at-park", sessionId, message: "sent mid-handoff" });

		if (shape === "after answering it") {
			expect(reply, JSON.stringify(reply)).toMatchObject({ success: true });
			expect(local).toEqual([]);
		} else {
			expect(reply).not.toMatchObject({ error: "predecessor_delivery_outcome_unknown" });
			expect(local.map((command) => command.message)).toEqual(["sent mid-handoff"]);
		}
	},
);

it.skipIf(process.platform === "win32")(
	"a socket_closing record a successor does not act on leaves the route serving (the pre-#8043 successor's path)",
	async () => {
		const host = await successorWithPredecessorClaim(cleanups);
		await host.predecessorHolds();
		await fakePredecessor(cleanups, host, {
			list_sessions: (stream, request) => answer(stream, request, { sessions: [] }),
			open_session: (stream, request) => answer(stream, request, { sessionId: "upstream-1" }),
			get_state: (stream, request) => {
				// An unknown code reaches `receive()` exactly as `host_handoff` does on a successor without this change.
				stream.write(serializeJsonLine({ type: "socket_closing", code: "unknown_future_code", retryable: true }));
				answer(stream, request, { isStreaming: false });
			},
		});
		const opened = await host.send({ type: "open_session", id: "routed", sessionPath: host.heldPath });
		const sessionId = (opened as { data: { sessionId: string } }).data.sessionId;

		expect(await host.send({ type: "get_state", id: "first", sessionId })).toMatchObject({ success: true });
		expect(await host.send({ type: "get_state", id: "second", sessionId })).toMatchObject({ success: true });
	},
);
