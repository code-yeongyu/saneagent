/**
 * senpi#5239: an extension abort (`ctx.abort()`) stops the running turn, but input the person already submitted
 * keeps its delivery. It used to be drained into the composer as an unsent draft, so an unattended session stalled
 * with the message sitting in the editor. A real interactive mode (virtual terminal, real composer) binds the
 * extension abort handler, which routes through `AgentSession.abort({ keepQueued: true })` (senpi#9340, #7861): the
 * queued entries themselves start the next turn, so images and custom messages survive, input handlers run once,
 * and a live Stop hold still keeps the queue waiting.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../harness.ts";

const QUEUED = "queued while the turn was running";
const IMAGE: ImageContent = { type: "image", data: "aW1hZ2UtNTIzOQ==", mimeType: "image/png" };
const cleanups: Array<() => unknown> = [];
beforeAll(() => initTheme("dark"));
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function userTexts(
	entries: Awaited<ReturnType<Awaited<ReturnType<typeof createHarness>>["sessionManager"]["getEntries"]>>,
) {
	return entries.flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const content = entry.message.content;
		return [
			typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join(""),
		];
	});
}

async function interactiveTurnHeldInTool() {
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const hold: AgentTool = {
		name: "hold",
		label: "Hold",
		description: "Holds the turn",
		parameters: Type.Object({}),
		execute: async () => {
			toolStarted.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	let extensionContext: ExtensionContext | undefined;
	let api: ExtensionAPI | undefined;
	const inputTexts: string[] = [];
	const harness = await createHarness({
		tools: [hold],
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("input", (event) => {
					inputTexts.push(event.text);
				});
				pi.on("tool_execution_start", (_event, ctx) => {
					extensionContext = ctx;
				});
			},
		],
	});
	cleanups.push(() => harness.cleanup());
	const requests: string[] = [];
	const queuedRequested = Promise.withResolvers<void>();
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
		(context) => {
			requests.push(JSON.stringify(context));
			queuedRequested.resolve();
			return fauxAssistantMessage("answered the queued message");
		},
		(context) => {
			requests.push(JSON.stringify(context));
			return fauxAssistantMessage("answered the queued custom message");
		},
	]);
	const runtime = Object.assign(Object.create(AgentSessionRuntime.prototype), { _session: harness.session });
	const mode = new InteractiveMode(runtime);
	const ui = new TUI(new VirtualTerminal(120, 40));
	Reflect.set(mode, "ui", ui);
	cleanups.push(() => ui.stop());
	const bind = Reflect.get(mode, "bindCurrentSessionExtensions");
	if (typeof bind !== "function") throw new TypeError("InteractiveMode lost its extension bind path");
	await bind.call(mode);
	const composer: { getText(): string } = Reflect.get(mode, "editor");
	const abort = vi.spyOn(harness.session, "abort");

	const run = harness.session.prompt("start");
	await toolStarted.promise;
	if (extensionContext === undefined || api === undefined) throw new Error("the extension saw no tool execution");
	return {
		harness,
		composer,
		abort,
		run,
		releaseTool: () => releaseTool.resolve(),
		extensionContext,
		api,
		inputTexts,
		requests,
		queuedRequested: queuedRequested.promise,
	};
}

describe("an extension abort keeps queued input delivering (senpi#5239)", () => {
	it("sends the queued follow-up once the aborted run is idle and never puts it in the composer", async () => {
		const turn = await interactiveTurnHeldInTool();
		await turn.harness.session.followUp(QUEUED);
		expect(turn.harness.session.getFollowUpMessages()).toEqual([QUEUED]);

		turn.extensionContext.abort();
		// senpi#9340: the TUI abort goes through AgentSession, keeping the queue.
		expect(turn.abort).toHaveBeenCalledWith({ keepQueued: true });
		expect(turn.composer.getText()).toBe("");
		turn.releaseTool();
		await turn.run;

		await turn.queuedRequested;
		await turn.harness.session.waitForIdle();

		expect(turn.requests).toHaveLength(1);
		expect(turn.requests[0]).toContain(QUEUED);
		expect(userTexts(await turn.harness.sessionManager.getEntries())).toEqual(["start", QUEUED]);
		expect(turn.harness.session.getFollowUpMessages()).toEqual([]);
		expect(turn.composer.getText()).toBe("");
	});

	it("delivers the queued entries themselves: the image and a queued custom message survive, input handlers run once", async () => {
		const turn = await interactiveTurnHeldInTool();
		await turn.harness.session.followUp(QUEUED, [IMAGE]);
		await turn.api.sendMessage(
			{ customType: "note-5239", content: "custom message queued behind the run", display: true },
			{ deliverAs: "followUp" },
		);

		turn.extensionContext.abort();
		turn.releaseTool();
		await turn.run;
		await turn.queuedRequested;
		await turn.harness.session.waitForIdle();

		expect(turn.requests).toHaveLength(2);
		expect(turn.requests[0]).toContain(QUEUED);
		expect(turn.requests[0]).toContain(IMAGE.data);
		expect(turn.requests[1]).toContain("custom message queued behind the run");
		expect(turn.harness.agent.peekQueuedMessages({ all: true })).toEqual([]);
		expect(turn.inputTexts.filter((text) => text === QUEUED)).toHaveLength(1);
		expect(turn.composer.getText()).toBe("");
	});

	it("keeps the queue waiting, without starting a turn, while a Stop hold is live", async () => {
		const turn = await interactiveTurnHeldInTool();
		await turn.harness.session.followUp(QUEUED);
		// The hold a user Stop places, live before the extension abort ends the run.
		Reflect.get(turn.harness.session, "_runHolds").stamp();
		expect(turn.harness.session.automaticInputHoldLive()).toBe(true);

		turn.extensionContext.abort();
		turn.releaseTool();
		await turn.run;
		await turn.harness.session.waitForIdle();
		await turn.harness.session.waitForSettledSessionWork();

		expect(turn.harness.faux.getCallLog()).toHaveLength(1);
		expect(turn.requests).toEqual([]);
		expect(turn.harness.session.getFollowUpMessages()).toEqual([QUEUED]);
		expect(turn.composer.getText()).toBe("");
	});
});
