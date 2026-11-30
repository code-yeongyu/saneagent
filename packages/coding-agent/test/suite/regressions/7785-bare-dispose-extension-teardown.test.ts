import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandoffHintExtension } from "../../../src/core/extensions/builtin/handoff-hint/index.ts";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import type { ExtensionAPI, SessionShutdownEvent } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

/**
 * senpi#7785: a bare `AgentSession.dispose()` (an SDK host, a test) retired the extension generation without
 * ever delivering `session_shutdown`, so every teardown an extension keeps there was skipped. The handoff-hint
 * prompt-cache timer stayed armed for ~300 s holding the disposed session's context, then threw
 * `StaleExtensionContextError` into whatever the process was doing. Retiring a generation now delivers its
 * `session_shutdown` first, exactly once.
 */
const PROMPT_CACHE_TTL_MS = 300_000;

describe("a bare dispose() tears extensions down (senpi#7785)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.useRealTimers();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("leaves no handoff-hint timer armed and nothing fires past the prompt-cache TTL", async () => {
		// Given a session whose finished turn armed the handoff-hint prompt-cache timer
		const harness = await createHarness({
			api: "anthropic-messages",
			extensionFactories: [{ factory: createHandoffHintExtension(), path: "<inline:handoff-hint>" }],
		});
		harnesses.push(harness);
		const extensionErrors: string[] = [];
		harness.getExtensionRunner().onError((error) => extensionErrors.push(`${error.event}: ${error.error}`));
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		harness.setResponses([fauxAssistantMessage("done")]);
		const timersBeforeTurn = vi.getTimerCount();
		await harness.session.prompt("hello");
		await harness.session.waitForIdle();
		expect(vi.getTimerCount()).toBeGreaterThan(timersBeforeTurn);

		// When the host disposes the session without emitting session_shutdown
		harness.session.dispose();
		await harness.session.whenToolChildClosed();
		const timersAfterDispose = vi.getTimerCount();
		await vi.advanceTimersByTimeAsync(PROMPT_CACHE_TTL_MS + 1_000);
		process.off("unhandledRejection", onUnhandled);

		// Then no timer of the disposed generation survives, and none throws into later work
		expect(timersAfterDispose).toBe(0);
		expect(unhandled).toEqual([]);
		expect(extensionErrors).toEqual([]);
	});

	it("delivers session_shutdown once, with a live context, whether or not the host emitted it first", async () => {
		const deliveries: Array<{ reason: SessionShutdownEvent["reason"]; sessionId: string }> = [];
		const recordShutdown = (pi: ExtensionAPI) => {
			pi.on("session_shutdown", (event, ctx) => {
				deliveries.push({ reason: event.reason, sessionId: ctx.sessionManager.getSessionId() });
			});
		};
		// Given a bare dispose, and a dispose after the host already emitted session_shutdown
		const bare = await createHarness({ extensionFactories: [recordShutdown] });
		const emitted = await createHarness({ extensionFactories: [recordShutdown] });
		harnesses.push(bare, emitted);

		// When
		bare.session.dispose();
		await emitSessionShutdownEvent(emitted.getExtensionRunner(), { type: "session_shutdown", reason: "reload" });
		emitted.session.dispose();

		// Then each generation heard exactly one session_shutdown, while its session was still readable
		expect(deliveries).toEqual([
			{ reason: "quit", sessionId: bare.session.sessionId },
			{ reason: "reload", sessionId: emitted.session.sessionId },
		]);
		expect(bare.getExtensionRunner().isActive).toBe(false);
	});
});
