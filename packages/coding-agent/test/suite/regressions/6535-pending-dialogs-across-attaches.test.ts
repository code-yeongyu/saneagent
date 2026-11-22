import { expect, it } from "vitest";
import { AgentSessionRuntime, createAgentSessionServices } from "../../../src/core/agent-session-runtime.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { createHarness } from "../harness.ts";
import { makeSink } from "../rpc-connection-harness.ts";

// #6535: a new binding's explicit get_state must include dialogs raised before it attached.
it("recovers and settles a confirm raised by an earlier binding of the same session", async () => {
	const abort = new AbortController();
	const answer = Promise.withResolvers<boolean>();
	const title = "Confirm across attaches";
	const harness = await createHarness({
		extensionFactories: [
			(pi) =>
				pi.registerCommand("hold-confirm", {
					handler: async (_args, ctx) => {
						void ctx.ui.confirm(title, "Continue?", { signal: abort.signal }).then(answer.resolve, answer.reject);
					},
				}),
		],
	});
	const handlers: ReturnType<typeof createRpcConnectionHandler>[] = [];
	try {
		const services = await createAgentSessionServices({
			cwd: harness.tempDir,
			agentDir: harness.session.agentDir,
			settingsManager: harness.settingsManager,
			modelRuntime: harness.session.modelRuntime,
			resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true },
		});
		const runtime = new AgentSessionRuntime(harness.session, services, async () => {
			throw new Error("The regression must retain the original session");
		});
		const bind = () => {
			const output = makeSink();
			const handler = createRpcConnectionHandler(runtime, output.sink, {
				sessionId: "retained",
				disposeRuntime: false,
			});
			handlers.push(handler);
			return {
				output,
				send: (frame: object) => handler.handleInputLine(JSON.stringify(frame)),
				async getState(id: string) {
					await handler.handleInputLine(JSON.stringify({ type: "get_state", id }));
					return output.waitFor((record) => record.type === "response" && record.id === id);
				},
			};
		};
		const first = bind();
		await first.send({ type: "prompt", id: "raise", message: "/hold-confirm" });
		const dialog = await first.output.waitFor(
			(record) => record.type === "extension_ui_request" && record.method === "confirm" && record.title === title,
		);
		expect(dialog.id).toBeTypeOf("string");
		const pending = [expect.objectContaining({ id: dialog.id, method: "confirm", title })];
		expect(await first.getState("before-attach")).toMatchObject({ success: true, data: { pendingDialogs: pending } });

		const second = bind();
		expect(await second.getState("after-attach")).toMatchObject({ success: true, data: { pendingDialogs: pending } });
		await second.send({ type: "extension_ui_response", id: "answer", uiRequestId: dialog.id, confirmed: true });
		expect(await second.output.waitFor((record) => record.id === "answer")).toMatchObject({
			success: true,
			disposition: "applied",
		});
		await expect(answer.promise).resolves.toBe(true);
		for (const binding of [first, second]) {
			expect(await binding.getState("after-answer")).toMatchObject({ success: true, data: { pendingDialogs: [] } });
		}
	} finally {
		abort.abort();
		for (const handler of handlers.reverse()) await handler.dispose();
		harness.cleanup();
	}
});
