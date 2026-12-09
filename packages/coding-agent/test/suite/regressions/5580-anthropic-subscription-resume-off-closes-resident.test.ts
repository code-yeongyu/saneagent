import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { overrideSdkBoundary } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import type { ContinuityObservation } from "../../../src/core/extensions/builtin/anthropic-subscription/session-observability.ts";
import {
	overrideContinuityObservabilityBoundary,
	resetContinuityObservabilityBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-observability.ts";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getSession,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { assistant } from "../../helpers/anthropic-subscription-restart-fixture.ts";
import {
	installScriptedSdk,
	installSingleAccountLane,
	resetScriptedSdk,
	sdkMessage,
	type TurnScript,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";

/**
 * senpi#5580: a reload that turns the resident lane off (`resumeMode: "off"`) kept the idle Claude Code process
 * alive. The next main turn skipped the resident lane before reaching any check that closes the stale entry, so
 * the process lived until the 30-minute idle reaper.
 */

const SESSION_ID = "issue-5580-resume-off";

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const answerTurn: TurnScript = (sessionId, userUuid, submission) => [
	sdkMessage({
		type: "assistant",
		message: { id: `message-${userUuid}`, type: "message", role: "assistant", content: [] },
		parent_tool_use_id: null,
		uuid: `assistant-${userUuid}`,
		session_id: sessionId,
	}),
	sdkMessage({
		type: "result",
		subtype: "success",
		result: `answer-${submission}`,
		user_message_uuid: userUuid,
		uuid: `result-${userUuid}`,
		session_id: sessionId,
	}),
];

const firstTurn: Context = { messages: [{ role: "user", content: "turn one", timestamp: 1 }] };
const secondTurn: Context = {
	messages: [...firstTurn.messages, assistant("turn one answer"), { role: "user", content: "turn two", timestamp: 3 }],
};

function mainTurn(context: Context): Promise<unknown> {
	return streamAnthropicSubscription(model, context, {
		cwd: process.cwd(),
		sessionId: SESSION_ID,
		streamKind: "main",
	}).result();
}

/** A one-shot query ends once its single prompt is answered, as the real SDK does. */
function installOneShotSdk(): { calls: number } {
	const counter = { calls: 0 };
	overrideSdkBoundary({
		query: () => {
			counter.calls++;
			return {
				async *[Symbol.asyncIterator]() {
					yield* answerTurn("one-shot", "one-shot-user", 1);
				},
				async interrupt() {},
				close() {},
			};
		},
	});
	return counter;
}

function turnResidentLaneOff(): void {
	const agentDir = process.env.SENPI_CODING_AGENT_DIR;
	if (agentDir === undefined) throw new Error("installSingleAccountLane sets the agent dir");
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ claudeSdkOauthProvider: { tokenInjection: "oauth-slots", resumeMode: "off" } }),
	);
}

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	resetScriptedSdk();
	resetContinuityObservabilityBoundary();
});

describe("senpi#5580 turning the resident lane off closes the resident Claude Code process", () => {
	it("closes the idle resident entry on the next turn and runs that turn on the non-resident path", async () => {
		// given a session whose first turn left a resident Claude Code process
		await installSingleAccountLane();
		installScriptedSdk(answerTurn);
		await mainTurn(firstTurn);
		const resident = getSession(SESSION_ID);
		expect(resident?.state).toBe("IDLE_SYNCED");

		// when the settings turn the resident lane off and the next turn runs
		turnResidentLaneOff();
		const oneShot = installOneShotSdk();
		const observed: ContinuityObservation[] = [];
		overrideContinuityObservabilityBoundary({ emit: (observation) => observed.push(observation) });
		await mainTurn(secondTurn);

		// then the old process is closed and the turn ran without a resident session
		expect(resident?.state).toBe("CLOSED");
		expect(getSession(SESSION_ID)).toBeUndefined();
		expect(oneShot.calls).toBe(1);
		expect(observed).toContainEqual(expect.objectContaining({ kind: "disabled", reason: "resume_mode_off" }));
	});
});
