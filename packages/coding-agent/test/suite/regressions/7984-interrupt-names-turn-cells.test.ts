// senpi#7984: the eval cells a turn detached are ended by that turn's own abort as well. `interrupt { background:
// "stop" }` must still stop and name them, so the turn's jobs are taken before its abort begins.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A cell that detaches the way senpi-codemode's do: its turn's job, ended by the turn's abort signal too. */
function detachingCells(stoppedByJob: string[]) {
	return (pi: ExtensionAPI): void => {
		pi.registerTool({
			name: "detach_cell",
			label: "detach_cell",
			description: "Starts a cell that keeps running after the call returns.",
			parameters: Type.Object({}),
			execute: async (toolCallId, _params, signal, _onUpdate, ctx) => {
				let ended = false;
				const release = ctx.registerRunBackgroundJob?.({
					kind: "eval_cell",
					id: toolCallId,
					description: "watch the page",
					stop: async () => {
						if (!ended) stoppedByJob.push(toolCallId);
						ended = true;
					},
				});
				signal?.addEventListener(
					"abort",
					() => {
						ended = true;
						release?.();
					},
					{ once: true },
				);
				return { content: [{ type: "text", text: "detached" }], details: {} };
			},
		});
	};
}

/** The turn's second model call blocks until the turn is aborted, so the turn is still running at the interrupt. */
function holdSecondCallUntilAbort(fixture: Fixture): Promise<void> {
	const entered = Promise.withResolvers<void>();
	const stream = fixture.harness.agent.streamFunction;
	let calls = 0;
	fixture.harness.agent.streamFunction = async (model, context, options) => {
		calls += 1;
		if (calls === 1) return stream(model, context, options);
		fixture.harness.agent.streamFunction = stream;
		entered.resolve();
		await new Promise<void>((resolve) => {
			if (options?.signal?.aborted) resolve();
			else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return stream(model, context, options);
	};
	return entered.promise;
}

describe("interrupt with background: stop and the cells the interrupted turn detached", () => {
	it("stops and names a detached cell the turn's own abort would end", async () => {
		const stoppedByJob: string[] = [];
		const fixture = await createIdentityHarness({ extensionFactories: [detachingCells(stoppedByJob)] });
		cleanups.push(() => fixture.cleanup());
		await fixture.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
		const rpc = fixture.bind();
		fixture.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("detach_cell", {}, { id: "cell-1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("held"),
		]);
		const held = holdSecondCallUntilAbort(fixture);
		await rpc.send({ type: "prompt", message: "start it", clientMessageId: "start" });
		await held;

		const answer = await rpc.send({ type: "interrupt", background: "stop" });

		expect(answer).toMatchObject({
			success: true,
			data: {
				interrupted: true,
				background: { stopped: [{ kind: "eval_cell", id: "cell-1", description: "watch the page" }], failed: [] },
			},
		});
		expect(stoppedByJob).toEqual(["cell-1"]);
	});
});
