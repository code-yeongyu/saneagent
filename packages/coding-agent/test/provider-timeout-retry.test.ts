import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createProviderTimeoutRetryPlan } from "../src/core/provider-timeout-retry.ts";

const STREAM_START_TIMEOUT_MS = 90_000;
const IDLE_TIMEOUT_MS = 300_000;
const STREAM_RETRY_TIMEOUT_MS = 30_000;

function stallMessage() {
	return fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: `Provider stream start timed out after ${STREAM_START_TIMEOUT_MS}ms`,
	});
}

describe("provider timeout retry plan", () => {
	it("preserves the configured provider timeouts on the retry request", () => {
		const plan = createProviderTimeoutRetryPlan({
			message: stallMessage(),
			streamRetryTimeoutMs: STREAM_RETRY_TIMEOUT_MS,
			timeoutMs: IDLE_TIMEOUT_MS,
			streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
		});

		expect(plan.options).toMatchObject({
			deferQueuedMessages: true,
			timeoutMs: IDLE_TIMEOUT_MS,
			streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
		});
	});

	it("keeps a liveness cap that already outlasts the granted guards", () => {
		const generousCapMs = STREAM_START_TIMEOUT_MS * 2;
		const plan = createProviderTimeoutRetryPlan({
			message: stallMessage(),
			streamRetryTimeoutMs: generousCapMs,
			timeoutMs: IDLE_TIMEOUT_MS,
			streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
		});

		expect(plan.watchdogTimeoutMs).toBe(generousCapMs);
	});

	it("never re-enables a disabled provider guard", () => {
		const plan = createProviderTimeoutRetryPlan({
			message: stallMessage(),
			streamRetryTimeoutMs: STREAM_RETRY_TIMEOUT_MS,
			timeoutMs: undefined,
			streamStartTimeoutMs: undefined,
		});

		expect(plan.options).toEqual({ deferQueuedMessages: true });
		// With no provider guard to outlast, the configured cap is the only bound.
		expect(plan.watchdogTimeoutMs).toBe(STREAM_RETRY_TIMEOUT_MS);
	});

	it("reconciles the cap against a stream-start guard reported with no idle guard", () => {
		const plan = createProviderTimeoutRetryPlan({
			message: stallMessage(),
			streamRetryTimeoutMs: STREAM_RETRY_TIMEOUT_MS,
			timeoutMs: undefined,
			streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
		});

		expect(plan.watchdogTimeoutMs).toBeGreaterThan(STREAM_START_TIMEOUT_MS);
	});

	it.each([
		["unset", undefined],
		["zero", 0],
	])(
		"disables the cap when the operator disabled it (%s), even with guards configured",
		(_label, streamRetryTimeoutMs) => {
			const plan = createProviderTimeoutRetryPlan({
				message: stallMessage(),
				streamRetryTimeoutMs,
				timeoutMs: IDLE_TIMEOUT_MS,
				streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
			});

			expect(plan.watchdogTimeoutMs).toBeUndefined();
		},
	);

	it("ignores messages that are not provider timeouts", () => {
		const plan = createProviderTimeoutRetryPlan({
			message: fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			streamRetryTimeoutMs: STREAM_RETRY_TIMEOUT_MS,
			timeoutMs: IDLE_TIMEOUT_MS,
			streamStartTimeoutMs: STREAM_START_TIMEOUT_MS,
		});

		expect(plan).toEqual({ options: {}, watchdogTimeoutMs: undefined });
	});
});
