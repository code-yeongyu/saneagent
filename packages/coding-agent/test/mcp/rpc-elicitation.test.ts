import { expect, it, vi } from "vitest";
import { runElicitationForm } from "../../src/core/extensions/builtin/mcp/elicitation.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createIdentityHarness } from "../suite/rpc-client-identity-harness.ts";

type Reply = { cancelled: true } | { value: string };

it.each([
	{ reply: { cancelled: true }, expected: { action: "cancel" } },
	{ reply: { value: "Yes" }, expected: { action: "accept", content: { confirmed: true } } },
	{ reply: { value: "No" }, expected: { action: "accept", content: { confirmed: false } } },
	{ reply: { value: " YES " }, expected: { action: "accept", content: { confirmed: true } } },
	{ reply: { value: "n" }, expected: { action: "accept", content: { confirmed: false } } },
	{ reply: { value: "not an answer" }, expected: { action: "cancel" } },
] satisfies Array<{ reply: Reply; expected: unknown }>)(
	"preserves an RPC boolean form answer $reply",
	async ({ reply, expected }) => {
		const host = await createIdentityHarness();
		const bound = Promise.withResolvers<ExtensionUIContext>();
		const bindExtensions = host.session.bindExtensions.bind(host.session);
		const spy = vi.spyOn(host.session, "bindExtensions").mockImplementation(async (bindings) => {
			if (bindings.uiContext) bound.resolve(bindings.uiContext);
			return bindExtensions(bindings);
		});
		try {
			const connection = host.bind();
			const ui = await bound.promise;
			const answered = new Set<unknown>();
			// The harness also matches records it already received, so skip frames this test answered.
			const answer = async (response: Reply) => {
				const frame = await connection.waitFor(
					(record) => record.type === "extension_ui_request" && !answered.has(record.id),
					5_000,
				);
				answered.add(frame.id);
				expect(frame.method).toBe("select");
				await connection.send({ type: "extension_ui_response", uiRequestId: frame.id, ...response });
				return frame.options;
			};
			const result = runElicitationForm(ui, {
				serverLabel: "fixture",
				message: "Confirm operation",
				requestedSchema: {
					type: "object",
					properties: { confirmed: { type: "boolean" } },
					required: ["confirmed"],
				},
			});
			await answer({ value: "Continue" });
			await answer(reply);
			if (expected.action === "accept") await answer({ value: "Submit" });
			else if ("value" in reply) expect(await answer({ value: "Cancel" })).toEqual(["Try again", "Cancel"]);
			await expect(result).resolves.toEqual(expected);
		} finally {
			spy.mockRestore();
			await host.cleanup();
		}
	},
);
