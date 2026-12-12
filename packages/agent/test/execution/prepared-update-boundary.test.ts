import { Type } from "typebox";
import { expect, it } from "vitest";
import { Agent } from "../../src/index.ts";
import type { AgentEvent, AgentTool } from "../../src/types.ts";
import { call, model, reply } from "./prepared-parity-fixture.ts";

// senpi#8535: the prepared pipeline and runToolCall share one body, so they share one update cutoff - the loop's. An
// update the tool queued as it settled reaches subscribers, before tool_execution_end; the result is unchanged.
it.each([
	["resolves", "end ok"],
	["rejects", "end! boom"],
] as const)("delivers an update queued as the prepared tool %s, before its end event", async (mode, end) => {
	const tool: AgentTool = {
		name: "queued",
		label: "queued",
		description: "Queues an update in the step it settles",
		parameters: Type.Object({}),
		async execute(_id, _args, _signal, onUpdate) {
			await onUpdate?.({ content: [{ type: "text", text: "before" }], details: {} });
			// Two hops past settlement: delivered only when the gate closes after the race's `.finally` step.
			void Promise.resolve()
				.then(() => {})
				.then(() => {})
				.then(() => onUpdate?.({ content: [{ type: "text", text: "queued" }], details: {} }));
			if (mode === "rejects") throw new Error("boom");
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
	let turns = 0;
	const agent = new Agent({
		initialState: { model, tools: [tool] },
		streamFn: () => reply(turns++ === 0 ? [call("c0", "queued")] : [{ type: "text", text: "done" }]),
	});
	const seen: string[] = [];
	agent.subscribe((event: AgentEvent) => {
		if (event.type === "tool_execution_update") seen.push(event.partialResult.content[0].text);
		if (event.type === "tool_execution_end")
			seen.push(`${event.isError ? "end!" : "end"} ${event.result.content[0].text}`);
	});
	await agent.prompt("go");
	expect(seen).toEqual(["before", "queued", end]);
});
