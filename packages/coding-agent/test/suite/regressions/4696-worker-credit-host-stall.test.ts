// Regression for senpi issue #4696: a session worker waiting for host credit failed itself with
// session_worker_credit_timeout after 5 s, so a host whose event loop stalled longer than that (GC, CPU
// starvation) quarantined healthy idle sessions. A late answer is a slow host, not a dead one.
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { reserveSessionWrite } from "../../../src/core/session-write-reservation.ts";
import { createWorkerCredit } from "../../../src/modes/rpc/session-worker-credit.ts";
import { SESSION_WORKER_LIMITS, WORKER_CREDIT_CODES } from "../../../src/modes/rpc/session-worker-protocol.ts";

class WorkerFailed extends Error {}

/**
 * Stands in for the host thread: it answers the worker's wait signal `answerAfterMs` after the wait starts.
 * A wait whose timeout ends before that sees no answer, like a real `Atomics.wait` on a stalled host.
 */
function hostAnsweringAfter(answerAfterMs: number) {
	return vi.spyOn(Atomics, "wait").mockImplementation((state, index, _value, timeout) => {
		if (!(state instanceof Int32Array)) throw new Error("credit signals are Int32Array");
		if (timeout === undefined || timeout >= answerAfterMs) {
			Atomics.store(state, index, WORKER_CREDIT_CODES.granted);
			return "ok";
		}
		return "timed-out";
	});
}

function credit() {
	const failures: string[] = [];
	const workerCredit = createWorkerCredit(
		() => {},
		(error) => {
			failures.push(error);
			throw new WorkerFailed(error);
		},
	);
	return { workerCredit, failures };
}

// An isolate installs its write reservation once (a second install throws), so the reservation cases share it.
const reservationRequests: unknown[] = [];
const reservationFailures: string[] = [];
createWorkerCredit(
	(message) => {
		reservationRequests.push(message);
	},
	(error) => {
		reservationFailures.push(error);
		throw new WorkerFailed(error);
	},
).installWriteReservation((path) => `canonical:${path}`);

afterEach(() => {
	vi.restoreAllMocks();
	reservationRequests.length = 0;
	reservationFailures.length = 0;
});

it("keeps a worker waiting through a 10 s host stall and completes the exchange once the host answers", () => {
	// Given: a host whose event loop is blocked for 10.5 s before it answers the credit request.
	hostAnsweringAfter(10_500);
	const { workerCredit, failures } = credit();

	// When: the worker asks for output credit.
	workerCredit.exchange((signal) => ({ type: "output", signal }) as never);

	// Then: the late answer is taken and the worker is not failed.
	expect(failures).toEqual([]);
});

it("keeps a declaration alive through the same stall", () => {
	hostAnsweringAfter(10_500);
	const { workerCredit, failures } = credit();

	expect(workerCredit.declareOnHost((signal) => ({ type: "declare", signal }) as never)).toBe("declared");
	expect(failures).toEqual([]);
});

it("fails a worker whose host never answers with the distinct deadlock reason, at the generous ceiling", () => {
	// Given: a host that never answers within any bound.
	const wait = hostAnsweringAfter(Number.POSITIVE_INFINITY);
	const { workerCredit, failures } = credit();

	// When / Then: the worker gives up only at the deadlock backstop, and says so.
	expect(() => workerCredit.exchange((signal) => ({ type: "output", signal }) as never)).toThrow(WorkerFailed);
	expect(failures).toEqual(["session_worker_credit_deadlock"]);
	expect(wait.mock.calls.at(-1)?.[3]).toBe(SESSION_WORKER_LIMITS.creditDeadlockMs);
	expect(SESSION_WORKER_LIMITS.creditDeadlockMs).toBeGreaterThanOrEqual(60_000);
});

it("keeps a write reservation waiting through the same stall and takes the late grant", () => {
	hostAnsweringAfter(10_500);

	expect(() => reserveSessionWrite("/sessions/a.jsonl")).not.toThrow();
	expect(reservationRequests).toEqual([
		expect.objectContaining({ type: "reserve", path: "canonical:/sessions/a.jsonl" }),
	]);
	expect(reservationFailures).toEqual([]);
});

it("fails a write reservation whose host never answers with the deadlock reason, at the generous ceiling", () => {
	const wait = hostAnsweringAfter(Number.POSITIVE_INFINITY);

	expect(() => reserveSessionWrite("/sessions/a.jsonl")).toThrow(WorkerFailed);
	expect(reservationFailures).toEqual(["session_worker_credit_deadlock"]);
	expect(wait.mock.calls.at(-1)?.[3]).toBe(SESSION_WORKER_LIMITS.creditDeadlockMs);
});

// The package testTimeout (30 s) sits far below creditDeadlockMs: a terminate that waited for the backstop fails it.
it("ends a real worker blocked in its credit wait as soon as the host terminates it", async () => {
	// Given: a real worker that asked for output credit from a host that never answers.
	const worker = new Worker(new URL("./4696-worker-credit-host-stall.worker.ts", import.meta.url), {
		execArgv: ["--import", "tsx"],
	});
	const messages: unknown[] = [];
	worker.on("message", (message) => messages.push(message));
	const [request] = await once(worker, "message");
	expect(request).toMatchObject({ type: "output" });

	// When: the host ends the worker while it waits.
	const exitCode = await worker.terminate();

	// Then: the thread ends with the wait unanswered; the worker neither settled nor failed itself.
	expect(exitCode).toBe(1);
	expect(messages).toEqual([request]);
});
