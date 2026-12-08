import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const startTool: AgentTool = {
	name: "start_detached",
	label: "Start detached",
	description: "Starts detached work",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "started" }], details: {} }),
};

async function custodyAndLifecycle(harness: Harness): Promise<string[]> {
	return (await harness.sessionManager.getEntries()).flatMap((entry) => {
		if (entry.type !== "custom") return [];
		const data = entry.data as { readonly state?: string };
		if (entry.customType === "work-custody") return [`custody:${data.state}`];
		if (entry.customType === "session-lifecycle" && data.state === "done") return ["lifecycle:done"];
		return [];
	});
}

it("writes custody an extension opens late in a tool call before the run's terminal 'done' record", async () => {
	const handlerStarted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const custodyOpened = Promise.withResolvers<void>();
	const harness = await createHarness({
		tools: [startTool],
		extensionFactories: [
			(pi) => {
				pi.on("tool_result", async () => {
					handlerStarted.resolve();
					await release.promise;
					// The registration settles a macrotask later, after the host stopped waiting on this handler.
					await new Promise<void>((resolve) => setImmediate(resolve));
					const custody = pi.lifecycle.obligations.open("detached:work", "background", "detached work");
					custody.close("cancelled");
					custodyOpened.resolve();
					return undefined;
				});
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("start_detached", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("never reached"),
	]);
	const idle = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_idle") return;
			unsubscribe();
			resolve();
		});
	});

	// Given: the tool's tool_result handler is still running its work when the turn is stopped.
	const run = harness.session.prompt("start it");
	await handlerStarted.promise;
	await harness.session.abort();
	release.resolve();
	await run;
	await Promise.all([idle, custodyOpened.promise]);

	// Then: the custody record lands before the run's terminal record.
	expect(await custodyAndLifecycle(harness)).toEqual(["custody:open", "custody:cancelled", "lifecycle:done"]);
});
