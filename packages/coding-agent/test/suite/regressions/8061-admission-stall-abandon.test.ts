import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientInputContext } from "../../../src/modes/rpc/client-message-events.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#8061 (delta review): a prompt is acknowledged before its admission reads the transcript's history and saves the
// session header. A draining host that abandons the prompt while one of those stalls answers it with a failure at once,
// releases the session, and the admission that resumes later never starts the prompt.

const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

describe("senpi#8061 an acknowledged prompt stalled in its admission", () => {
	it.each(["persistHeaderNow", "reduceHistory"] as const)(
		"answers a failure and never starts the prompt when %s stalls past the handoff grace",
		async (stage) => {
			// Given
			const fixture = await createIdentityHarness();
			fixtures.push(fixture);
			fixture.harness.setResponses([fauxAssistantMessage("never")]);
			const manager = fixture.session.sessionManager;
			const stall = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const io = new Set<Promise<unknown>>();
			const original = manager[stage].bind(manager) as (...args: unknown[]) => Promise<unknown>;
			vi.spyOn(manager, stage).mockImplementation(((...args: unknown[]) => {
				// Only this prompt's own admission stalls; other reads of the session pass.
				if (clientInputContext.getStore()?.clientMessageId !== "stalled-8061") return original(...args);
				entered.resolve();
				const call = stall.promise.then(() => original(...args));
				io.add(call);
				return call;
			}) as never);
			const quiesce = async (): Promise<void> => {
				for (let seen = -1; seen !== io.size;) {
					seen = io.size;
					await Promise.allSettled([...io]);
					await new Promise((resolve) => setImmediate(resolve));
				}
			};
			const prompt = vi.spyOn(fixture.session, "prompt");
			const rpc = fixture.bind();

			// When
			const response = rpc.send({ type: "prompt", message: "stalled", clientMessageId: "stalled-8061" });
			await entered.promise;
			expect(rpc.handler.pendingPrompts()).toHaveLength(1);
			for (const preflight of rpc.handler.openPreflights()) preflight.abandon();

			// Then
			try {
				expect(await response).toMatchObject({ success: false, errorCode: "handoff_preflight_expired" });
				await Promise.all(rpc.handler.pendingPrompts());
				expect(rpc.handler.pendingPrompts()).toHaveLength(0);
			} finally {
				stall.resolve();
			}
			await quiesce();
			expect(prompt).not.toHaveBeenCalled();
			expect(rpc.messages().filter((record) => record.type === "response")).toHaveLength(1);
			expect(fixture.session.messages.some((message) => message.role === "user")).toBe(false);
		},
	);
});
