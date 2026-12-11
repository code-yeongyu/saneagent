import { existsSync, readFileSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#8514: a draining host answers an abandoned input "Nothing was recorded; send it again." That has to be literally
// true of the transcript: the input it abandoned in its preflight leaves no `session-lifecycle` record behind, neither a
// `running` state nor a bumped `humanInputRevision`, so the parked file never ends in a turn that never ran.

const MARKER = "hold-preflight-8514";

const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

type LifecycleLine = { state: string; humanInputRevision: number; seq: number };

function lifecycleRecords(file: string): LifecycleLine[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: LifecycleLine })
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === "session-lifecycle" && entry.data ? [entry.data] : [],
		);
}

describe("senpi#8514 an input abandoned in its preflight", () => {
	it.each([
		["a fresh session", false],
		["a session whose last turn settled", true],
	] as const)("leaves no lifecycle record in %s", async (_label, settledTurnFirst) => {
		// Given
		const hold = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const fixture = await createIdentityHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => {
						if (!event.prompt.includes(MARKER)) return;
						entered.resolve();
						await hold.promise;
					});
				},
			],
		});
		fixtures.push(fixture);
		fixture.harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("never")]);
		const rpc = fixture.bind();
		if (settledTurnFirst) {
			const settled = Promise.withResolvers<void>();
			const unsubscribe = fixture.session.subscribe((event) => {
				if (event.type === "session_lifecycle" && event.lifecycle.state === "done") settled.resolve();
			});
			expect(await rpc.send({ type: "prompt", message: "first" })).toMatchObject({ success: true });
			await settled.promise;
			unsubscribe();
		}
		const file = fixture.session.sessionFile;
		if (file === undefined) throw new Error("The persistent fixture has no session file");
		const before = lifecycleRecords(file);

		// When
		const response = rpc.send({ type: "prompt", message: `${MARKER} abandoned` });
		await entered.promise;
		try {
			for (const preflight of rpc.handler.openPreflights()) preflight.abandon();
			expect(await response).toMatchObject({ success: false, errorCode: "handoff_preflight_expired" });
		} finally {
			hold.resolve();
		}
		await Promise.all(rpc.handler.pendingPrompts());
		await fixture.session.waitForIdle();

		// Then
		expect(lifecycleRecords(file)).toEqual(before);
		expect(fixture.session.messages.filter((message) => message.role === "user")).toHaveLength(
			settledTurnFirst ? 1 : 0,
		);
	});
});
