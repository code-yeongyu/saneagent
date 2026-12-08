import { type AssistantMessage, isProviderStreamStallError, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMessageEventStream } from "../../ai/src/utils/event-stream.ts";
import { Agent } from "../src/index.ts";

/**
 * senpi#4608 policy: a provider request that receives no bytes at all (no events, no `ping` events, no `:` keep-alives)
 * for the transport-silence bound is dead on a route that sends keep-alives while the model thinks, so the attempt ends
 * with a retryable stall. Every route shows a status once bytes have stopped for 15 s, cleared by the next byte.
 */

const BOUND_MS = 60_000;
const NOTICE_MS = 15_000;

function model(api: "anthropic-messages" | "openai-completions", baseUrl: string): Model<typeof api> {
	return {
		id: "fixture",
		name: "fixture",
		api,
		provider: "fixture",
		baseUrl,
		reasoning: false,
		input: ["text"],
		contextWindow: 100000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

function partial(target: Model<"anthropic-messages" | "openai-completions">): AssistantMessage {
	return {
		role: "assistant",
		api: target.api,
		provider: target.provider,
		model: target.id,
		content: [],
		timestamp: 1,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function startTurn(target: Model<"anthropic-messages" | "openai-completions">, transportSilenceTimeoutMs: number) {
	const stream = new AssistantMessageEventStream();
	const requested = Promise.withResolvers<() => void>();
	const agent = new Agent({
		initialState: { model: target },
		transportSilenceTimeoutMs,
		streamFn: (_model, _context, options) => {
			requested.resolve(() => options?.onTransportActivity?.());
			return stream;
		},
	});
	const statuses: Array<number | undefined> = [];
	agent.onTransportSilence((status) => statuses.push(status.silentSince));
	let settled = false;
	const running = agent.prompt("fixture").finally(() => {
		settled = true;
	});
	const answer = () => {
		const message = partial(target);
		message.content.push({ type: "text", text: "answer" });
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
		stream.end(message);
	};
	return { agent, statuses, running, requested: requested.promise, answer, isSettled: () => settled };
}

function lastAssistant(agent: Agent): AssistantMessage {
	const message = agent.state.messages.at(-1);
	if (message?.role !== "assistant") throw new Error("the turn ended without an assistant message");
	return message;
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("transport-silence bound (senpi#4608)", () => {
	it("ends a request that receives no bytes on a keep-alive route with a retryable stall, showing the wait from 15 s", async () => {
		const turn = startTurn(model("anthropic-messages", "https://api.anthropic.com"), BOUND_MS);
		try {
			await turn.requested;
			const requestedAt = Date.now();
			await vi.advanceTimersByTimeAsync(NOTICE_MS - 1);
			expect(turn.statuses).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(turn.statuses).toEqual([requestedAt]);
			await vi.advanceTimersByTimeAsync(BOUND_MS - NOTICE_MS);
			expect(turn.isSettled()).toBe(true);
			const message = lastAssistant(turn.agent);
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toBe(
				`Provider transport went silent and timed out after ${BOUND_MS}ms (raise transportSilenceTimeoutMs: retry.provider.transportSilenceTimeoutMs in senpi settings; 0 disables)`,
			);
			expect(isProviderStreamStallError(message)).toBe(true);
			expect(turn.statuses).toEqual([requestedAt, undefined]);
		} finally {
			turn.agent.abort();
			await turn.running;
		}
	});

	it("keeps a request alive through 10 minutes of keep-alives and clears the wait on the next byte", async () => {
		const turn = startTurn(model("anthropic-messages", "https://api.anthropic.com"), BOUND_MS);
		const keepAlive = await turn.requested;
		for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 10_000) {
			await vi.advanceTimersByTimeAsync(10_000);
			keepAlive();
		}
		expect(turn.statuses).toEqual([]);
		const quietFrom = Date.now();
		await vi.advanceTimersByTimeAsync(NOTICE_MS + 5_000);
		keepAlive();
		expect(turn.statuses).toEqual([quietFrom, undefined]);
		expect(turn.isSettled()).toBe(false);
		turn.answer();
		await turn.running;
		expect(lastAssistant(turn.agent).stopReason).toBe("stop");
		expect(turn.statuses).toEqual([quietFrom, undefined]);
	});

	it.each([
		{
			name: "a gateway not known to send keep-alives",
			target: model("openai-completions", "https://gateway.example/v1"),
			bound: BOUND_MS,
		},
		{
			name: "a keep-alive route with the bound disabled",
			target: model("anthropic-messages", "https://api.anthropic.com"),
			bound: 0,
		},
	])("shows the wait but does not end the request on $name", async ({ target, bound }) => {
		const turn = startTurn(target, bound);
		const requestedAt = Date.now();
		await turn.requested;
		await vi.advanceTimersByTimeAsync(BOUND_MS * 2);
		expect(turn.isSettled()).toBe(false);
		expect(turn.statuses).toEqual([requestedAt]);
		turn.answer();
		await turn.running;
		expect(lastAssistant(turn.agent).stopReason).toBe("stop");
		expect(turn.statuses).toEqual([requestedAt, undefined]);
	});
});
