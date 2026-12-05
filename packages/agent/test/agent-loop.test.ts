import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { agentLoop, agentLoopContinue, runAgentLoop, runToolCall } from "../src/index.ts";
import type { CustomMessage } from "../src/harness/messages.ts";
import { setDefaultStreamFn } from "../src/index.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
} from "../src/types.ts";

// Mock stream for testing - mimics MockAssistantStream
class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

class ThrowingAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	private readonly thrownError: Error;

	constructor(thrownError: Error) {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
		this.thrownError = thrownError;
	}

	override async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		const partial = createAssistantMessage([{ type: "text", text: "partial answer" }]);
		yield { type: "start", partial };
		yield { type: "text_delta", contentIndex: 0, delta: "partial answer", partial };
		throw this.thrownError;
	}

	override result(): Promise<AssistantMessage> {
		return Promise.reject(this.thrownError);
	}
}

class HangingAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}

	override async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		const partial = createAssistantMessage([{ type: "text", text: "partial answer" }]);
		yield { type: "start", partial };
		await new Promise<never>(() => {});
	}
}

class RejectingReturnAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}

	override [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		return {
			next: () => new Promise<IteratorResult<AssistantMessageEvent>>(() => {}),
			return: () => Promise.reject(new Error("StreamStartTimeoutError")),
		};
	}
}

async function collectAgentEvents(
	stream: AsyncIterable<AgentEvent> & { result(): Promise<AgentMessage[]> },
	timeoutMs = 100,
): Promise<{ events: AgentEvent[]; messages: AgentMessage[] }> {
	const events: AgentEvent[] = [];
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			(async () => {
				for await (const event of stream) {
					events.push(event);
				}
				return { events, messages: await stream.result() };
			})(),
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(() => reject(new Error("agentLoop stream did not terminate")), timeoutMs);
			}),
		]);
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
	}
}

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

function createUserMessage(text: string): UserMessage {
	return {
		role: "user",
		content: text,
		timestamp: Date.now(),
	};
}

// Simple identity converter for tests - just passes through standard messages
function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(isLlmMessage);
}

function isLlmMessage(message: AgentMessage): message is Message {
	return (
		message.role === "system" ||
		message.role === "user" ||
		message.role === "assistant" ||
		message.role === "toolResult"
	);
}

function createThinkingPartial(thinking: string, contentIndex = 0): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	content[contentIndex] = { type: "thinking", thinking };
	return createAssistantMessage(content);
}

function getThinkingBlock(message: AgentMessage, contentIndex = 0) {
	if (message.role !== "assistant") throw new Error("Expected assistant message");
	const block = message.content[contentIndex];
	if (block?.type !== "thinking") throw new Error("Expected thinking block");
	return block;
}

function createThinkingTestConfig(): AgentLoopConfig {
	return { model: createModel(), convertToLlm: identityConverter };
}

class ThrowingThinkingAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	private readonly thrownError: Error;
	private readonly partial: AssistantMessage;

	constructor(thrownError: Error, partial: AssistantMessage) {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
		this.thrownError = thrownError;
		this.partial = partial;
	}

	override async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		yield { type: "start", partial: createAssistantMessage([]) };
		yield { type: "thinking_start", contentIndex: 0, partial: this.partial };
		throw this.thrownError;
	}

	override result(): Promise<AssistantMessage> {
		return Promise.reject(this.thrownError);
	}
}

describe("default stream function compatibility", () => {
	it("uses the configured default when a legacy caller omits streamFn", async () => {
		let calls = 0;
		setDefaultStreamFn(() => {
			calls++;
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "fallback" }]),
				});
			});
			return stream;
		});

		try {
			const context: AgentContext = { messages: [], tools: [] };
			const config: AgentLoopConfig = { model: createModel(), convertToLlm: identityConverter };
			const stream = Reflect.apply(agentLoop, undefined, [
				[createUserMessage("Hello")],
				context,
				config,
				undefined,
			]) as ReturnType<typeof agentLoop>;

			await stream.result();
			expect(calls).toBe(1);
		} finally {
			setDefaultStreamFn(undefined);
		}
	});
});

describe("agentLoop with AgentMessage", () => {
	it("stamps thinking timing on a completed thinking block", async () => {
		const start = createThinkingPartial("");
		const delta = createThinkingPartial("reasoning");
		const end = createThinkingPartial("reasoning");
		const final = createThinkingPartial("reasoning");
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => {
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({ type: "start", partial: createAssistantMessage([]) });
					response.push({ type: "thinking_start", contentIndex: 0, partial: start });
					response.push({ type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial: delta });
					response.push({ type: "thinking_end", contentIndex: 0, content: "reasoning", partial: end });
					response.push({
						type: "text_delta",
						contentIndex: 1,
						delta: "answer",
						partial: createAssistantMessage([
							{ type: "thinking", thinking: "reasoning" },
							{ type: "text", text: "answer" },
						]),
					});
					response.push({ type: "done", reason: "stop", message: final });
				});
				return response;
			},
		);
		const { messages } = await collectAgentEvents(stream);
		const block = getThinkingBlock(messages[1] as AssistantMessage);
		expect(typeof block.startedAt).toBe("number");
		expect(typeof block.endedAt).toBe("number");
		expect(block.endedAt).toBeGreaterThanOrEqual(block.startedAt as number);
	});

	it("stamps independent timing for two thinking blocks", async () => {
		const start = createAssistantMessage([
			{ type: "thinking", thinking: "" },
			{ type: "thinking", thinking: "" },
		]);
		const final = createAssistantMessage([
			{ type: "thinking", thinking: "one" },
			{ type: "thinking", thinking: "two" },
		]);
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => {
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({ type: "start", partial: createAssistantMessage([]) });
					response.push({ type: "thinking_start", contentIndex: 0, partial: start });
					response.push({
						type: "thinking_end",
						contentIndex: 0,
						content: "one",
						partial: createAssistantMessage([
							{ type: "thinking", thinking: "one" },
							{ type: "thinking", thinking: "" },
						]),
					});
					response.push({
						type: "thinking_start",
						contentIndex: 1,
						partial: createAssistantMessage([
							{ type: "thinking", thinking: "one" },
							{ type: "thinking", thinking: "" },
						]),
					});
					response.push({ type: "thinking_end", contentIndex: 1, content: "two", partial: final });
					response.push({ type: "done", reason: "stop", message: final });
				});
				return response;
			},
		);
		const { messages } = await collectAgentEvents(stream);
		for (const index of [0, 1]) {
			const block = getThinkingBlock(messages[1] as AssistantMessage, index);
			expect(typeof block.startedAt).toBe("number");
			expect(typeof block.endedAt).toBe("number");
			expect(block.endedAt).toBeGreaterThanOrEqual(block.startedAt as number);
		}
	});

	it("keeps startedAt stable across thinking updates", async () => {
		const partials = [
			createThinkingPartial(""),
			createThinkingPartial("reasoning"),
			createThinkingPartial("reasoning"),
		];
		const final = createThinkingPartial("reasoning");
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => {
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({ type: "start", partial: createAssistantMessage([]) });
					response.push({ type: "thinking_start", contentIndex: 0, partial: partials[0] });
					response.push({ type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial: partials[1] });
					response.push({ type: "thinking_end", contentIndex: 0, content: "reasoning", partial: partials[2] });
					response.push({ type: "done", reason: "stop", message: final });
				});
				return response;
			},
		);
		const { events } = await collectAgentEvents(stream);
		const startedAts = events
			.filter(
				(event): event is Extract<AgentEvent, { type: "message_update" }> =>
					event.type === "message_update" && event.assistantMessageEvent.type.startsWith("thinking_"),
			)
			.map((event) => getThinkingBlock(event.message).startedAt);
		expect(startedAts).toHaveLength(3);
		expect(startedAts.every((startedAt) => typeof startedAt === "number")).toBe(true);
		const startedAtBytes = startedAts.map((startedAt) => JSON.stringify(startedAt));
		expect(startedAtBytes.every((startedAt) => startedAt === startedAtBytes[0])).toBe(true);
	});

	for (const { name, script } of [
		{
			name: "on abort error events",
			script: (response: MockAssistantStream) => {
				response.push({ type: "thinking_start", contentIndex: 0, partial: createThinkingPartial("") });
				response.push({ type: "error", reason: "aborted", error: createThinkingPartial("") });
			},
		},
		{
			name: "when an unterminated stream falls through",
			script: (response: MockAssistantStream) => {
				response.push({ type: "thinking_start", contentIndex: 0, partial: createThinkingPartial("") });
				response.end(createThinkingPartial(""));
			},
		},
		{
			name: "gracefully when an indexed block is missing",
			script: (response: MockAssistantStream) => {
				const partial = createAssistantMessage([
					{ type: "thinking", thinking: "" },
					{ type: "thinking", thinking: "" },
				]);
				response.push({ type: "thinking_start", contentIndex: 0, partial });
				response.push({ type: "thinking_start", contentIndex: 1, partial });
				response.push({ type: "done", reason: "stop", message: createThinkingPartial("one") });
			},
		},
	]) {
		it(`closes thinking timing ${name}`, async () => {
			const stream = agentLoop(
				[createUserMessage("Hello")],
				{ systemPrompt: "Test", messages: [], tools: [] },
				createThinkingTestConfig(),
				undefined,
				() => {
					const response = new MockAssistantStream();
					queueMicrotask(() => {
						response.push({ type: "start", partial: createAssistantMessage([]) });
						script(response);
					});
					return response;
				},
			);
			const { messages } = await collectAgentEvents(stream);
			const block = getThinkingBlock(messages[1] as AssistantMessage);
			expect(typeof block.startedAt).toBe("number");
			expect(typeof block.endedAt).toBe("number");
			expect(block.endedAt).toBeGreaterThanOrEqual(block.startedAt as number);
		});
	}

	it("closes thinking timing when abort throws from the reader", async () => {
		const partial = createThinkingPartial("");
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => new ThrowingThinkingAssistantStream(new Error("aborted"), partial),
		);
		const { messages } = await collectAgentEvents(stream);
		const block = getThinkingBlock(messages[1] as AssistantMessage);
		expect(typeof block.startedAt).toBe("number");
		expect(typeof block.endedAt).toBe("number");
		expect(block.endedAt).toBeGreaterThanOrEqual(block.startedAt as number);
	});

	it("leaves messages without thinking events unaffected", async () => {
		const final = createAssistantMessage([{ type: "text", text: "answer" }]);
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => {
				const response = new MockAssistantStream();
				queueMicrotask(() => response.push({ type: "done", reason: "stop", message: final }));
				return response;
			},
		);
		const { messages } = await collectAgentEvents(stream);
		expect(messages[1]).toBe(final);
		expect("startedAt" in final.content[0]).toBe(false);
		expect("endedAt" in final.content[0]).toBe(false);
	});

	it("stamps endedAt on the thinking_end message update", async () => {
		const start = createThinkingPartial("");
		const end = createThinkingPartial("reasoning");
		const final = createThinkingPartial("reasoning");
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: "Test", messages: [], tools: [] },
			createThinkingTestConfig(),
			undefined,
			() => {
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({ type: "start", partial: createAssistantMessage([]) });
					response.push({ type: "thinking_start", contentIndex: 0, partial: start });
					response.push({ type: "thinking_end", contentIndex: 0, content: "reasoning", partial: end });
					response.push({ type: "done", reason: "stop", message: final });
				});
				return response;
			},
		);
		const { events } = await collectAgentEvents(stream);
		const endUpdate = events.find(
			(event) => event.type === "message_update" && event.assistantMessageEvent.type === "thinking_end",
		);
		if (endUpdate?.type !== "message_update") throw new Error("Expected thinking_end update");
		expect(typeof getThinkingBlock(endUpdate.message).endedAt).toBe("number");
	});

	it("should emit events with AgentMessage types", async () => {
		const context: AgentContext = {
			messages: [],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("Hello");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Hi there!" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should have user message and assistant message
		expect(messages.length).toBe(2);
		expect(messages[0].role).toBe("user");
		expect(messages[1].role).toBe("assistant");

		// Verify event sequence
		const eventTypes = events.map((e) => e.type);
		expect(eventTypes).toContain("agent_start");
		expect(eventTypes).toContain("turn_start");
		expect(eventTypes).toContain("message_start");
		expect(eventTypes).toContain("message_end");
		expect(eventTypes).toContain("turn_end");
		expect(eventTypes).toContain("agent_end");
	});

	it("should build provider context exclusively from transcript messages", async () => {
		const initialSystem: AgentMessage = {
			role: "system",
			content: "Transcript prompt",
			toolsAdded: [],
			timestamp: 1,
		};
		const context: AgentContext = {
			messages: [],
			tools: [],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};
		const stream = agentLoop(
			[initialSystem, createUserMessage("Hello")],
			context,
			config,
			undefined,
			(_model, providerContext) => {
				// The provider receives a transcript: no top-level prompt or tool fields.
				expect(Object.keys(providerContext)).toEqual(["messages"]);
				expect(providerContext.messages[0]).toBe(initialSystem);
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				});
				return response;
			},
		);

		await stream.result();
	});

	it("should emit a terminal assistant error when stream creation throws", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			throw new Error("provider exploded before stream");
		});

		const { events, messages } = await collectAgentEvents(stream);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("error");
		expect(assistantMessage?.errorMessage).toBe("provider exploded before stream");
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	it("should preserve partial content when provider iteration throws mid-stream", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			return new ThrowingAssistantStream(new Error("network disconnected"));
		});

		const { events, messages } = await collectAgentEvents(stream);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("error");
		expect(assistantMessage?.errorMessage).toBe("network disconnected");
		expect(assistantMessage?.content).toEqual([{ type: "text", text: "partial answer" }]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_update",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	it("should handle a rejected stream cleanup during stream start timeout", async () => {
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (error: unknown) => unhandledRejections.push(error);
		const context: AgentContext = { systemPrompt: "You are helpful.", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			streamStartTimeoutMs: 20,
		};

		process.on("unhandledRejection", onUnhandledRejection);
		try {
			const stream = agentLoop(
				[createUserMessage("Hello")],
				context,
				config,
				undefined,
				() => new RejectingReturnAssistantStream(),
			);
			const { events, messages } = await collectAgentEvents(stream, 500);
			const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
			expect(assistantMessage?.stopReason).toBe("error");
			expect(assistantMessage?.errorMessage).toContain("Provider stream start timed out after 20ms");
			expect(assistantMessage?.errorMessage).toContain("retry.provider.streamStartTimeoutMs");
			expect(events.map((event) => event.type)).toEqual([
				"agent_start",
				"turn_start",
				"message_start",
				"message_end",
				"message_start",
				"message_end",
				"turn_end",
				"agent_end",
			]);
			await new Promise<void>((resolve) => queueMicrotask(resolve));
			expect(unhandledRejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
		}
	});

	it("should fail the turn when provider stream stays idle past timeoutMs", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			timeoutMs: 20,
		};

		const stream = agentLoop([userPrompt], context, config, undefined, () => new HangingAssistantStream());

		const { events, messages } = await collectAgentEvents(stream, 500);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("error");
		expect(assistantMessage?.errorMessage).toBe("Idle timeout waiting for provider stream after 20ms");
		expect(assistantMessage?.content).toEqual([{ type: "text", text: "partial answer" }]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	it("should abort the provider request when the stream stays idle past timeoutMs", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			timeoutMs: 20,
		};

		let requestSignal: AbortSignal | undefined;
		const stream = agentLoop([userPrompt], context, config, undefined, (_model, _context, options) => {
			requestSignal = options?.signal;
			return new HangingAssistantStream();
		});

		const { messages } = await collectAgentEvents(stream, 500);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("error");
		expect(requestSignal?.aborted).toBe(true);
		expect(String(requestSignal?.reason)).toContain("Idle timeout waiting for provider stream after 20ms");
	});

	it("should abort the provider request signal when the caller aborts mid-stream", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};
		const controller = new AbortController();

		let requestSignal: AbortSignal | undefined;
		const stream = agentLoop([userPrompt], context, config, controller.signal, (_model, _context, options) => {
			requestSignal = options?.signal;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const partial = createAssistantMessage([{ type: "text", text: "partial answer" }]);
				mockStream.push({ type: "start", partial });
				controller.abort();
			});
			return mockStream;
		});

		const { messages } = await collectAgentEvents(stream, 500);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("aborted");
		expect(requestSignal?.aborted).toBe(true);
	});

	it("should register one abort listener while reading a provider stream", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};
		const controller = new AbortController();
		const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");

		const stream = agentLoop([userPrompt], context, config, controller.signal, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const partialOne = createAssistantMessage([{ type: "text", text: "one" }]);
				const partialTwo = createAssistantMessage([{ type: "text", text: "two" }]);
				const finalMessage = createAssistantMessage([{ type: "text", text: "done" }]);
				mockStream.push({ type: "start", partial: partialOne });
				mockStream.push({ type: "text_delta", contentIndex: 0, delta: "two", partial: partialTwo });
				mockStream.push({ type: "done", reason: "stop", message: finalMessage });
			});
			return mockStream;
		});

		await collectAgentEvents(stream);

		const abortListenerAdds = addEventListenerSpy.mock.calls.filter(([type]) => type === "abort");
		expect(abortListenerAdds).toHaveLength(1);
	});

	it("should attach fallback error details when a terminal error event omits them", async () => {
		const context: AgentContext = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [],
		};
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				mockStream.push({
					type: "error",
					reason: "error",
					error: createAssistantMessage([{ type: "text", text: "" }], "error"),
				});
			});
			return mockStream;
		});

		const { messages } = await collectAgentEvents(stream);
		const assistantMessage = messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistantMessage?.stopReason).toBe("error");
		expect(assistantMessage?.errorMessage).toBe("Error");
	});

	it("should handle custom message types via convertToLlm", async () => {
		const notification: CustomMessage = {
			role: "custom",
			customType: "notification",
			content: "This is a notification",
			display: false,
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			messages: [notification],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("Hello");

		let convertedMessages: Message[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (messages) => {
				// Filter out custom notifications, convert rest
				convertedMessages = messages
					.filter((message) => message.role !== "custom" || message.customType !== "notification")
					.filter(isLlmMessage);
				return convertedMessages;
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		// The notification should have been filtered out in convertToLlm
		expect(convertedMessages.length).toBe(1); // Only user message
		expect(convertedMessages[0].role).toBe("user");
	});

	it("should apply transformContext before convertToLlm", async () => {
		const context: AgentContext = {
			messages: [
				createUserMessage("old message 1"),
				createAssistantMessage([{ type: "text", text: "old response 1" }]),
				createUserMessage("old message 2"),
				createAssistantMessage([{ type: "text", text: "old response 2" }]),
			],
			tools: [],
		};

		const userPrompt: AgentMessage = createUserMessage("new message");

		let transformedMessages: AgentMessage[] = [];
		let convertedMessages: Message[] = [];

		const config: AgentLoopConfig = {
			model: createModel(),
			transformContext: async (messages) => {
				// Keep only last 2 messages (prune old ones)
				transformedMessages = messages.slice(-2);
				return transformedMessages;
			},
			convertToLlm: (messages) => {
				convertedMessages = messages.filter(
					(m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
				) as Message[];
				return convertedMessages;
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const _ of stream) {
			// consume
		}

		// transformContext should have been called first, keeping only last 2
		expect(transformedMessages.length).toBe(2);
		// Then convertToLlm receives the pruned messages
		expect(convertedMessages.length).toBe(2);
	});

	it("should handle tool calls and results", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const toolUsage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const patchedToolUsage = {
			input: 5,
			output: 6,
			cacheRead: 7,
			cacheWrite: 8,
			totalTokens: 26,
			cost: { input: 0.5, output: 0.6, cacheRead: 0.7, cacheWrite: 0.8, total: 2.6 },
		};
		let observedToolUsage: typeof toolUsage | undefined;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					usage: toolUsage,
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo something");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			afterToolCall: async ({ result }) => {
				observedToolUsage = result.usage;
				return { usage: patchedToolUsage };
			},
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// First call: return tool call
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					// Second call: return final response
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		// Tool should have been executed
		expect(executed).toEqual(["hello"]);

		// Should have tool execution events
		const toolStart = events.find((e) => e.type === "tool_execution_start");
		const toolEnd = events.find((e) => e.type === "tool_execution_end");
		expect(toolStart).toBeDefined();
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBe(false);
		}
		expect(observedToolUsage).toEqual(toolUsage);
		const messages = await stream.result();
		const toolResult = messages.find((message) => message.role === "toolResult");
		expect(toolResult?.role === "toolResult" ? toolResult.usage : undefined).toEqual(patchedToolUsage);
	});

	it("should not execute tool calls from a length-truncated assistant message", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// Output hit the token limit mid tool call. The salvage parser can
					// produce arguments that validate but are silently truncated, so
					// nothing in this message may execute.
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hel" } }],
						"length",
					);
					stream.push({ type: "done", reason: "length", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, streamFn);
		for await (const event of stream) {
			events.push(event);
		}

		// The tool must never execute with potentially truncated arguments.
		expect(executed).toEqual([]);

		const toolEnd = events.find((e) => e.type === "tool_execution_end");
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBe(true);
			const text = toolEnd.result.content.find((c: { type: string }) => c.type === "text");
			expect(text && "text" in text ? text.text : "").toContain("output token limit");
		}

		// The loop continues so the model can re-issue the tool call.
		expect(callIndex).toBe(2);
		const messages = await stream.result();
		expect(messages[messages.length - 1].role).toBe("assistant");
	});

	it("should keep mixed complete and incomplete tool result messages in source order", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executedIds: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(toolCallId, params) {
				executedIds.push(toolCallId);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo both")], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					mockStream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{ type: "toolCall", id: "complete-id", name: "echo", arguments: { value: "complete" } },
								{
									type: "toolCall",
									id: "incomplete-id",
									name: "echo",
									arguments: { value: "partial" },
									incomplete: true,
								},
							],
							"toolUse",
						),
					});
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const event of stream) {
			events.push(event);
		}

		expect(executedIds).toEqual(["complete-id"]);
		const incompleteEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
				event.type === "tool_execution_end" && event.toolCallId === "incomplete-id",
		);
		expect(incompleteEnd?.isError).toBe(true);
		const toolResultIds = events.flatMap((event) => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") return [];
			return [event.message.toolCallId];
		});
		expect(toolResultIds).toEqual(["complete-id", "incomplete-id"]);
		expect(callIndex).toBe(2);
	});

	it("should retry after an incomplete flagged-only tool call with an error message", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const execute = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "should not execute" }],
			details: {},
		}));
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			execute,
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const stream = agentLoop([createUserMessage("echo")], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					mockStream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{
									type: "toolCall",
									id: "incomplete-id",
									name: "echo",
									arguments: { value: "partial" },
									incomplete: true,
									errorMessage: "Tool call was truncated mid-arguments",
								},
							],
							"toolUse",
						),
					});
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		expect(execute).not.toHaveBeenCalled();
		expect(callIndex).toBe(2);
		const messages = await stream.result();
		const toolResult = messages.find(
			(message): message is Extract<AgentMessage, { role: "toolResult" }> => message.role === "toolResult",
		);
		expect(toolResult?.isError).toBe(true);
		const errorText = toolResult?.content.find((content) => content.type === "text");
		expect(errorText && "text" in errorText ? errorText.text : "").toBe(
			"Tool call was truncated mid-arguments. Re-issue the tool call with complete arguments.",
		);
	});

	it("should not call beforeToolCall for an incomplete flagged tool call", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const execute = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "should not execute" }],
			details: {},
		}));
		const beforeToolCall = vi.fn(async () => undefined);
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			execute,
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			beforeToolCall,
		};

		let callIndex = 0;
		const stream = agentLoop([createUserMessage("echo")], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					mockStream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{
									type: "toolCall",
									id: "incomplete-id",
									name: "echo",
									arguments: { value: "partial" },
									incomplete: true,
								},
							],
							"toolUse",
						),
					});
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		expect(beforeToolCall).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		expect(callIndex).toBe(2);
	});

	it("returns a registered removed-tool hint before extension hooks", async () => {
		const beforeToolCall = vi.fn(async () => undefined);
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			beforeToolCall,
			removedToolHints: {
				exec: 'exec was removed; use eval({ language: "js", code }) instead.',
			},
		};
		let callIndex = 0;
		const stream = agentLoop([createUserMessage("run code")], context, config, undefined, () => {
			const response = new MockAssistantStream();
			queueMicrotask(() => {
				response.push({
					type: "done",
					reason: callIndex === 0 ? "toolUse" : "stop",
					message:
						callIndex++ === 0
							? createAssistantMessage(
									[{ type: "toolCall", id: "removed-exec", name: "exec", arguments: {} }],
									"toolUse",
								)
							: createAssistantMessage([{ type: "text", text: "done" }]),
				});
			});
			return response;
		});

		for await (const _event of stream) {
			// consume
		}

		const messages = await stream.result();
		const result = messages.find(
			(message): message is Extract<AgentMessage, { role: "toolResult" }> => message.role === "toolResult",
		);
		expect(result?.isError).toBe(true);
		expect(result?.content).toEqual([
			{ type: "text", text: 'Tool exec not found. exec was removed; use eval({ language: "js", code }) instead.' },
		]);
		expect(beforeToolCall).not.toHaveBeenCalled();
	});

	it("should execute mutated beforeToolCall args without revalidation", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: Array<string | number> = [];
		const tool: AgentTool<typeof toolSchema, { value: string | number }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value as string | number);
				return {
					content: [{ type: "text", text: `echoed: ${String(params.value)}` }],
					details: { value: params.value as string | number },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo something");

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			beforeToolCall: async ({ args }) => {
				const mutableArgs = args as { value: string | number };
				mutableArgs.value = 123;
				return undefined;
			},
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);
		for await (const _event of stream) {
			// consume
		}

		expect(executed).toEqual([123]);
	});

	it("should prepare tool arguments for validation", async () => {
		const replaceSchema = Type.Object({ oldText: Type.String(), newText: Type.String() });
		const toolSchema = Type.Object({ edits: Type.Array(replaceSchema) });
		const executed: Array<Array<{ oldText: string; newText: string }>> = [];
		const tool: AgentTool<typeof toolSchema, { count: number }> = {
			name: "edit",
			label: "Edit",
			description: "Edit tool",
			parameters: toolSchema,
			prepareArguments(args) {
				if (!args || typeof args !== "object") {
					return args as { edits: { oldText: string; newText: string }[] };
				}
				const input = args as {
					edits?: Array<{ oldText: string; newText: string }>;
					oldText?: string;
					newText?: string;
				};
				if (typeof input.oldText !== "string" || typeof input.newText !== "string") {
					return args as { edits: { oldText: string; newText: string }[] };
				}
				return {
					edits: [...(input.edits ?? []), { oldText: input.oldText, newText: input.newText }],
				};
			},
			async execute(_toolCallId, params) {
				executed.push(params.edits);
				return {
					content: [{ type: "text", text: `edited ${params.edits.length}` }],
					details: { count: params.edits.length },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("edit something");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{
								type: "toolCall",
								id: "tool-1",
								name: "edit",
								arguments: { oldText: "before", newText: "after" },
							},
						],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					stream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return stream;
		};

		const stream = agentLoop([userPrompt], context, config, undefined, streamFn);
		for await (const _event of stream) {
			// consume
		}

		expect(executed).toEqual([[{ oldText: "before", newText: "after" }]]);
	});

	it("should emit tool_execution_end in completion order but persist tool results in source order", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		let firstResolved = false;
		let parallelObserved = false;
		let releaseFirst: (() => void) | undefined;
		const firstDone = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});

		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					await firstDone;
					firstResolved = true;
				}
				if (params.value === "second" && !firstResolved) {
					parallelObserved = true;
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo both");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			toolExecution: "parallel",
		};

		let callIndex = 0;
		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
			// Barrier (plan P0-01b, G3): "first" finishes only once "second" has ended, so the
			// batch completes only if both bodies run in one wave; no timer decides the order.
			if (event.type === "tool_execution_end" && event.toolCallId === "tool-2") releaseFirst?.();
		}

		const toolExecutionEndIds = events.flatMap((event) => {
			if (event.type !== "tool_execution_end") {
				return [];
			}
			return [event.toolCallId];
		});
		const toolResultIds = events.flatMap((event) => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") {
				return [];
			}
			return [event.message.toolCallId];
		});
		const turnToolResultIds = events.flatMap((event) => {
			if (event.type !== "turn_end") {
				return [];
			}
			return event.toolResults.map((toolResult) => toolResult.toolCallId);
		});

		expect(parallelObserved).toBe(true);
		expect(toolExecutionEndIds).toEqual(["tool-2", "tool-1"]);
		expect(toolResultIds).toEqual(["tool-1", "tool-2"]);
		expect(turnToolResultIds).toEqual(["tool-1", "tool-2"]);
	});

	// senpi#6265: four parallel generate_image-shaped calls in one turn, call 1 with a real array and
	// calls 2-4 with the array's JSON text (the observed wire). Every call must run with its paths.
	it("runs every parallel call with its declared array argument (#6265)", async () => {
		const toolSchema = Type.Object({
			prompt: Type.String(),
			reference_image_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 5 })),
		});
		const received = new Map<string, unknown>();
		const tool: AgentTool<typeof toolSchema, undefined> = {
			name: "generate_image",
			label: "Generate image",
			description: "Image tool",
			parameters: toolSchema,
			async execute(toolCallId, params) {
				received.set(toolCallId, params.reference_image_paths);
				return { content: [{ type: "text", text: "ok" }], details: undefined };
			},
		};
		const intended = [
			["/refs/a.png", "/refs/b.png"],
			["/refs/c.png"],
			["/refs/d.png", "/refs/e.png"],
			["/refs/f.png"],
		];
		const toolCalls: AgentToolCall[] = intended.map((paths, index) => ({
			type: "toolCall",
			id: `tool-${index + 1}`,
			name: "generate_image",
			arguments: {
				prompt: `image ${index + 1}`,
				reference_image_paths: index === 0 ? paths : JSON.stringify(paths),
			},
		}));

		let callIndex = 0;
		const stream = agentLoop(
			[createUserMessage("four images")],
			{ messages: [], tools: [tool] },
			{ model: createModel(), convertToLlm: identityConverter, toolExecution: "parallel" },
			undefined,
			() => {
				const mockStream = new MockAssistantStream();
				queueMicrotask(() => {
					const message =
						callIndex === 0
							? createAssistantMessage(toolCalls, "toolUse")
							: createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: callIndex === 0 ? "toolUse" : "stop", message });
					callIndex++;
				});
				return mockStream;
			},
		);

		const failed: string[] = [];
		for await (const event of stream) {
			if (event.type === "tool_execution_end" && event.isError) failed.push(event.toolCallId);
		}

		expect(failed).toEqual([]);
		expect(toolCalls.map((toolCall) => received.get(toolCall.id))).toEqual(intended);
	});

	it("should inject queued messages after all tool calls complete", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `ok:${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("start");
		const queuedUserMessage: AgentMessage = createUserMessage("interrupt");

		let queuedDelivered = false;
		let callIndex = 0;
		let sawInterruptInContext = false;

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			toolExecution: "sequential",
			getSteeringMessages: async () => {
				// Return steering message after tool execution has started.
				if (executed.length >= 1 && !queuedDelivered) {
					queuedDelivered = true;
					return [queuedUserMessage];
				}
				return [];
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([userPrompt], context, config, undefined, (_model, ctx, _options) => {
			// Check if interrupt message is in context on second call
			if (callIndex === 1) {
				sawInterruptInContext = ctx.messages.some(
					(m) => m.role === "user" && typeof m.content === "string" && m.content === "interrupt",
				);
			}

			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// First call: return two tool calls
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					// Second call: return final response
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const event of stream) {
			events.push(event);
		}

		// Both tools should execute before steering is injected
		expect(executed).toEqual(["first", "second"]);

		const toolEnds = events.filter(
			(e): e is Extract<AgentEvent, { type: "tool_execution_end" }> => e.type === "tool_execution_end",
		);
		expect(toolEnds.length).toBe(2);
		expect(toolEnds[0].isError).toBe(false);
		expect(toolEnds[1].isError).toBe(false);

		// Queued message should appear in events after both tool result messages
		const eventSequence = events.flatMap((event) => {
			if (event.type !== "message_start") return [];
			if (event.message.role === "toolResult") return [`tool:${event.message.toolCallId}`];
			if (event.message.role === "user" && typeof event.message.content === "string") {
				return [event.message.content];
			}
			return [];
		});
		expect(eventSequence).toContain("interrupt");
		expect(eventSequence.indexOf("tool:tool-1")).toBeLessThan(eventSequence.indexOf("interrupt"));
		expect(eventSequence.indexOf("tool:tool-2")).toBeLessThan(eventSequence.indexOf("interrupt"));

		// Interrupt message should be in context when second LLM call is made
		expect(sawInterruptInContext).toBe(true);
	});

	it("should stop before polling steering when a tool aborts the run", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const controller = new AbortController();
		const queuedUserMessage: AgentMessage = createUserMessage("queued after abort");
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "wait",
			label: "Wait",
			description: "Wait for abort",
			parameters: toolSchema,
			async execute(_toolCallId, _params, signal) {
				if (!signal?.aborted) {
					await new Promise<void>((resolve) => {
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				}
				throw new Error("Operation aborted");
			},
		};

		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};

		let steeringPolls = 0;
		let queuedDelivered = false;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			getSteeringMessages: async () => {
				steeringPolls++;
				if (!controller.signal.aborted || queuedDelivered) {
					return [];
				}
				queuedDelivered = true;
				return [queuedUserMessage];
			},
		};

		let llmCalls = 0;
		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("start")], context, config, controller.signal, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (llmCalls === 1) {
					mockStream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[{ type: "toolCall", id: "tool-1", name: "wait", arguments: { value: "abort" } }],
							"toolUse",
						),
					});
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "processed queued" }]),
					});
				}
			});
			return mockStream;
		});

		for await (const event of stream) {
			events.push(event);
			if (event.type === "tool_execution_start") {
				controller.abort();
			}
		}

		const messages = await stream.result();
		const userTexts = messages.flatMap((message) => {
			if (message.role !== "user") return [];
			if (typeof message.content === "string") return [message.content];
			return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
		});

		expect(llmCalls).toBe(1);
		expect(steeringPolls).toBe(1);
		expect(userTexts).toEqual(["start"]);
		expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
		expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
	});

	it("should keep sequential tool calls mutually exclusive with default parallel config", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		let firstResolved = false;
		let parallelObserved = false;

		const slowTool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: toolSchema,
			executionMode: "sequential",
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					// Barrier (plan P0-01b, G3): the executor dispatches a batch through microtasks
					// only, so once the microtask queue drains, any body dispatched alongside this
					// one has already started. No timer decides whether "second" overlaps.
					await new Promise<void>((resolve) => setImmediate(resolve));
					firstResolved = true;
				}
				if (params.value === "second" && !firstResolved) {
					parallelObserved = true;
				}
				return {
					content: [{ type: "text", text: `slow: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [slowTool],
		};

		const userPrompt: AgentMessage = createUserMessage("run both");
		// config is parallel (default), but tool forces sequential
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "slow", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "slow", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		expect(parallelObserved).toBe(false);

		const toolResultIds = events.flatMap((event) => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") {
				return [];
			}
			return [event.message.toolCallId];
		});
		expect(toolResultIds).toEqual(["tool-1", "tool-2"]);
	});

	it("should run parallel tools together after an earlier sequential tool completes", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executionOrder: string[] = [];
		let releaseSlow: (() => void) | undefined;
		let releaseFast: (() => void) | undefined;
		const slowDone = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		const fastDone = new Promise<void>((resolve) => {
			releaseFast = resolve;
		});
		let slowFinished = false;
		let fastStartedBeforeSlowFinished = false;
		let activeFastTools = 0;
		let parallelFastObserved = false;

		const slowTool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: toolSchema,
			executionMode: "sequential",
			async execute(_toolCallId, params) {
				executionOrder.push(`slow:${params.value}`);
				if (params.value === "a") {
					await slowDone;
				}
				slowFinished = true;
				return {
					content: [{ type: "text", text: `slow: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const fastTool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "fast",
			label: "Fast",
			description: "Fast tool",
			parameters: toolSchema,
			// no executionMode = defaults to parallel
			async execute(_toolCallId, params) {
				if (!slowFinished) {
					fastStartedBeforeSlowFinished = true;
				}
				activeFastTools++;
				if (activeFastTools === 2) {
					parallelFastObserved = true;
				}
				executionOrder.push(`fast:${params.value}`);
				if (params.value === "c") releaseFast?.();
				// b runs until c has started, so the overlap is observed without a timer; a scheduler that ran the two
				// one after the other reaches the bound with c not yet started and fails the parallel assertion.
				if (params.value === "b")
					await Promise.race([fastDone, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
				activeFastTools--;
				return {
					content: [{ type: "text", text: `fast: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [slowTool, fastTool],
		};

		const userPrompt: AgentMessage = createUserMessage("run both");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			// parallel by default, but slowTool forces sequential
		};

		let callIndex = 0;
		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "slow", arguments: { value: "a" } },
							{ type: "toolCall", id: "tool-2", name: "fast", arguments: { value: "b" } },
							{ type: "toolCall", id: "tool-3", name: "fast", arguments: { value: "c" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
					setTimeout(() => releaseSlow?.(), 20);
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		expect(executionOrder[0]).toBe("slow:a");
		expect(fastStartedBeforeSlowFinished).toBe(false);
		expect(parallelFastObserved).toBe(true);
		expect(executionOrder).toEqual(["slow:a", "fast:b", "fast:c"]);

		const toolResultIds = events.flatMap((event) => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") {
				return [];
			}
			return [event.message.toolCallId];
		});
		expect(toolResultIds).toEqual(["tool-1", "tool-2", "tool-3"]);
	});

	it("should allow parallel execution when all tools have executionMode=parallel", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		let firstResolved = false;
		let parallelObserved = false;
		let secondStarted: (() => void) | undefined;
		const second = new Promise<void>((resolve) => {
			secondStarted = resolve;
		});
		// The first call runs until the second has started, so the test sees overlap without depending on a timer; a
		// scheduler that ran them one after the other would reach the bound with the second call not yet started.
		const overlapBound = new Promise<void>((resolve) => setTimeout(resolve, 5_000));

		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			executionMode: "parallel",
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					await Promise.race([second, overlapBound]);
					firstResolved = true;
				}
				if (params.value === "second") {
					if (!firstResolved) parallelObserved = true;
					secondStarted?.();
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const userPrompt: AgentMessage = createUserMessage("echo both");
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		let callIndex = 0;
		const stream = agentLoop([userPrompt], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		// With executionMode=parallel, second tool should start before first finishes
		expect(parallelObserved).toBe(true);
	});

	describe("tool batch interleave (characterization, plan P0-01a G2)", () => {
		const interleaveSchema = Type.Object({});
		const interleaveBatch: AgentToolCall[] = [
			{ type: "toolCall", id: "a", name: "par", arguments: {} },
			{ type: "toolCall", id: "b", name: "par", arguments: {} },
			{ type: "toolCall", id: "s", name: "seq", arguments: {} },
			{ type: "toolCall", id: "c", name: "par", arguments: {} },
			{ type: "toolCall", id: "d", name: "par", arguments: {} },
		];

		// Runs one batch [a, b, s, c, d] (s is executionMode "sequential") and records
		// tool bodies and tool events in the order the loop produces them. Gated bodies
		// wait until the emit sink opens their gate on a named event, so the order is
		// decided by the executor alone, never by timers.
		async function runInterleave(
			toolExecution: AgentLoopConfig["toolExecution"],
			openGateOn: Record<string, string> = {},
		): Promise<string[]> {
			const trace: string[] = [];
			const gates = new Map<string, () => void>();
			const gated = new Map<string, Promise<void>>();
			for (const id of Object.values(openGateOn)) {
				gated.set(id, new Promise<void>((resolve) => gates.set(id, resolve)));
			}
			const execute: AgentTool<typeof interleaveSchema>["execute"] = async (toolCallId) => {
				trace.push(`run:${toolCallId}`);
				await gated.get(toolCallId);
				trace.push(`done:${toolCallId}`);
				return { content: [{ type: "text", text: toolCallId }], details: undefined };
			};
			const tool = (
				name: string,
				executionMode?: AgentTool["executionMode"],
			): AgentTool<typeof interleaveSchema> => ({
				name,
				label: name,
				description: name,
				parameters: interleaveSchema,
				...(executionMode ? { executionMode } : {}),
				execute,
			});
			const context: AgentContext = { messages: [], tools: [tool("par"), tool("seq", "sequential")] };
			const config: AgentLoopConfig = {
				model: createModel(),
				convertToLlm: identityConverter,
				...(toolExecution ? { toolExecution } : {}),
			};
			let callIndex = 0;
			await runAgentLoop(
				[createUserMessage("run the batch")],
				context,
				config,
				(event) => {
					let label: string | undefined;
					if (event.type === "tool_execution_start") label = `start:${event.toolCallId}`;
					if (event.type === "tool_execution_end") label = `end:${event.toolCallId}`;
					if (event.type === "message_end" && event.message.role === "toolResult") {
						label = `result:${event.message.toolCallId}`;
					}
					if (!label) return;
					trace.push(label);
					const opens = openGateOn[label];
					if (opens) gates.get(opens)?.();
				},
				undefined,
				() => {
					const mockStream = new MockAssistantStream();
					const reason = callIndex === 0 ? "toolUse" : "stop";
					const message =
						reason === "toolUse"
							? createAssistantMessage(interleaveBatch, reason)
							: createAssistantMessage([{ type: "text", text: "done" }], reason);
					callIndex++;
					queueMicrotask(() => mockStream.push({ type: "done", reason, message }));
					return mockStream;
				},
			);
			return trace;
		}

		it("toolExecution sequential finishes each call, result message included, before the next starts", async () => {
			const trace = await runInterleave("sequential");
			expect(trace).toEqual(
				["a", "b", "s", "c", "d"].flatMap((id) => [
					`start:${id}`,
					`run:${id}`,
					`done:${id}`,
					`end:${id}`,
					`result:${id}`,
				]),
			);
		});

		it("default parallel config runs waves around the sequential call and emits results in source order", async () => {
			// a waits until b has ended, and c waits until d has ended: both leading and
			// trailing waves must be running concurrently for the batch to finish at all.
			const trace = await runInterleave(undefined, { "end:b": "a", "end:d": "c" });
			expect(trace).toEqual([
				"start:a",
				"start:b",
				"start:s",
				"start:c",
				"start:d",
				"run:a",
				"run:b",
				"done:b",
				"end:b",
				"done:a",
				"end:a",
				"run:s",
				"done:s",
				"end:s",
				"run:c",
				"run:d",
				"done:d",
				"end:d",
				"done:c",
				"end:c",
				"result:a",
				"result:b",
				"result:s",
				"result:c",
				"result:d",
			]);
		});
	});

	it("runs finishTurn after tool-result messages and before turn_end", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: params.value }],
					details: { value: params.value },
					terminate: true,
				};
			},
		};
		const ordering: string[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			finishTurn: ({ context, toolResults }) => {
				ordering.push("finishTurn");
				expect(toolResults).toHaveLength(1);
				expect(context.messages.at(-1)?.role).toBe("toolResult");
			},
		};

		await runAgentLoop(
			[createUserMessage("echo")],
			{ messages: [], tools: [tool] },
			config,
			(event) => {
				if (event.type === "message_end") ordering.push(`message_end:${event.message.role}`);
				if (event.type === "turn_end") ordering.push("turn_end");
			},
			undefined,
			() => {
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
							"toolUse",
						),
					});
				});
				return stream;
			},
		);

		expect(ordering.slice(-3)).toEqual(["message_end:toolResult", "finishTurn", "turn_end"]);
	});

	// senpi#3029: consumers key persisted entries by the message_end object, so a normalized copy loses its entry.
	it.each([
		{
			label: "a stop response with a pending tool call",
			response: () =>
				createAssistantMessage([{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }], "stop"),
			normalized: "toolUse",
		},
		{
			label: "a toolUse response without a tool call",
			response: () => createAssistantMessage([{ type: "text", text: "done" }], "toolUse"),
			normalized: "stop",
		},
	] as const)(
		"emits $label on message_end already normalized and hands that object to finishTurn and turn_end",
		async ({ response, normalized }) => {
			const tool: AgentTool = {
				name: "echo",
				label: "Echo",
				description: "Echo tool",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			};
			const ended: AssistantMessage[] = [];
			const finished: AssistantMessage[] = [];
			const turnEnded: AgentMessage[] = [];
			let providerCalls = 0;
			await runAgentLoop(
				[createUserMessage("run")],
				{ messages: [], tools: [tool] },
				{
					model: createModel(),
					convertToLlm: identityConverter,
					finishTurn: ({ message }) => {
						finished.push(message);
					},
				},
				(event) => {
					if (event.type === "message_end" && event.message.role === "assistant") ended.push(event.message);
					if (event.type === "turn_end") turnEnded.push(event.message);
				},
				undefined,
				() => {
					const message =
						providerCalls++ === 0 ? response() : createAssistantMessage([{ type: "text", text: "end" }]);
					const stream = new MockAssistantStream();
					queueMicrotask(() =>
						stream.push({ type: "done", reason: message.stopReason, message } as AssistantMessageEvent),
					);
					return stream;
				},
			);

			expect(ended[0]?.stopReason).toBe(normalized);
			expect(finished[0]).toBe(ended[0]);
			expect(turnEnded[0]).toBe(ended[0]);
		},
	);

	it.each(["error", "aborted"] as const)(
		"runs finishTurn for a %s assistant before turn_end without changing the hard exit",
		async (reason) => {
			const ordering: string[] = [];
			let providerCalls = 0;
			let steeringPolls = 0;
			let followUpPolls = 0;
			await runAgentLoop(
				[createUserMessage("run")],
				{ messages: [], tools: [] },
				{
					model: createModel(),
					convertToLlm: identityConverter,
					finishTurn: ({ message }) => {
						expect(message.stopReason).toBe(reason);
						ordering.push("finishTurn");
						return { action: "continue" };
					},
					getSteeringMessages: async () => {
						steeringPolls++;
						return [];
					},
					getFollowUpMessages: async () => {
						followUpPolls++;
						return [createUserMessage("queued")];
					},
				},
				(event) => {
					if (event.type === "turn_end") ordering.push("turn_end");
				},
				undefined,
				() => {
					providerCalls++;
					const stream = new MockAssistantStream();
					queueMicrotask(() => {
						stream.push({
							type: "error",
							reason,
							error: {
								...createAssistantMessage([], reason),
								errorMessage: reason,
							},
						});
					});
					return stream;
				},
			);

			expect(ordering).toEqual(["finishTurn", "turn_end"]);
			expect(providerCalls).toBe(1);
			expect(steeringPolls).toBe(1);
			expect(followUpPolls).toBe(0);
		},
	);

	it("action:end skips queue polling and next-turn preparation", async () => {
		const toolSchema = Type.Object({});
		const tool: AgentTool<typeof toolSchema, undefined> = {
			name: "noop",
			label: "Noop",
			description: "Noop tool",
			parameters: toolSchema,
			async execute() {
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		let providerCalls = 0;
		let steeringPolls = 0;
		let followUpPolls = 0;
		let prepareNextTurnCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			finishTurn: () => ({ action: "end" }),
			prepareNextTurn: () => {
				prepareNextTurnCalls++;
				return undefined;
			},
			getSteeringMessages: async () => {
				steeringPolls++;
				return [];
			},
			getFollowUpMessages: async () => {
				followUpPolls++;
				return [createUserMessage("queued")];
			},
		};

		const stream = agentLoop([createUserMessage("run")], { messages: [], tools: [tool] }, config, undefined, () => {
			providerCalls++;
			const response = new MockAssistantStream();
			queueMicrotask(() => {
				response.push({
					type: "done",
					reason: "toolUse",
					message: createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }],
						"toolUse",
					),
				});
			});
			return response;
		});
		await stream.result();

		expect(providerCalls).toBe(1);
		expect(steeringPolls).toBe(1);
		expect(followUpPolls).toBe(0);
		expect(prepareNextTurnCalls).toBe(0);
	});

	it("makes exactly one context-only request when no natural request satisfies continuation", async () => {
		let providerCalls = 0;
		let finishCalls = 0;
		const stream = agentLoop(
			[createUserMessage("run")],
			{ messages: [], tools: [] },
			{
				model: createModel(),
				convertToLlm: identityConverter,
				finishTurn: () => {
					finishCalls++;
					return finishCalls === 1 ? { action: "continue" } : undefined;
				},
			},
			undefined,
			() => {
				providerCalls++;
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: `response ${providerCalls}` }]),
					});
				});
				return response;
			},
		);
		await stream.result();

		expect(providerCalls).toBe(2);
		expect(finishCalls).toBe(2);
	});

	it("lets a natural tool-result request satisfy continuation", async () => {
		const toolSchema = Type.Object({});
		const tool: AgentTool<typeof toolSchema, undefined> = {
			name: "noop",
			label: "Noop",
			description: "Noop tool",
			parameters: toolSchema,
			async execute() {
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		let providerCalls = 0;
		let finishCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			finishTurn: () => {
				finishCalls++;
				return finishCalls === 1 ? { action: "continue" } : undefined;
			},
		};

		const stream = agentLoop([createUserMessage("run")], { messages: [], tools: [tool] }, config, undefined, () => {
			providerCalls++;
			const response = new MockAssistantStream();
			queueMicrotask(() => {
				const message =
					providerCalls === 1
						? createAssistantMessage([{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }], "toolUse")
						: createAssistantMessage([{ type: "text", text: "done" }]);
				response.push({ type: "done", reason: providerCalls === 1 ? "toolUse" : "stop", message });
			});
			return response;
		});
		await stream.result();

		expect(providerCalls).toBe(2);
		expect(finishCalls).toBe(2);
	});

	it.each(["steering", "follow-up"] as const)("lets a natural %s request satisfy continuation", async (queueKind) => {
		const queuedMessage = createUserMessage(queueKind);
		let providerCalls = 0;
		let finishCalls = 0;
		let steeringPolls = 0;
		let followUpDelivered = false;
		const secondRequestUsers: string[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			finishTurn: () => {
				finishCalls++;
				return finishCalls === 1 ? { action: "continue" } : undefined;
			},
			getSteeringMessages: async () => {
				steeringPolls++;
				return queueKind === "steering" && steeringPolls === 2 ? [queuedMessage] : [];
			},
			getFollowUpMessages: async () => {
				if (queueKind !== "follow-up" || followUpDelivered) return [];
				followUpDelivered = true;
				return [queuedMessage];
			},
		};

		const stream = agentLoop(
			[createUserMessage("run")],
			{ messages: [], tools: [] },
			config,
			undefined,
			(_model, context) => {
				providerCalls++;
				if (providerCalls === 2) {
					secondRequestUsers.push(
						...context.messages.flatMap((message) =>
							message.role === "user" && typeof message.content === "string" ? [message.content] : [],
						),
					);
				}
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				});
				return response;
			},
		);
		await stream.result();

		expect(providerCalls).toBe(2);
		expect(finishCalls).toBe(2);
		expect(secondRequestUsers).toContain(queueKind);
	});

	it("prepares the initial request after pending messages and can replace request state", async () => {
		const replacementModel = { ...createModel(), id: "replacement", name: "replacement" };
		const canonicalMessage = createUserMessage("canonical projection");
		const steeringMessage = createUserMessage("steering");
		const completedMessages: AgentMessage[] = [];
		let steeringDelivered = false;
		let prepareCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			getSteeringMessages: async () => {
				if (steeringDelivered) return [];
				steeringDelivered = true;
				return [steeringMessage];
			},
			prepareRequest: ({ context }) => {
				prepareCalls++;
				expect(completedMessages).toContain(steeringMessage);
				expect(context.messages).toContain(steeringMessage);
				return {
					context: { ...context, messages: [canonicalMessage] },
					model: replacementModel,
					thinkingLevel: "high",
				};
			},
		};

		await runAgentLoop(
			[createUserMessage("prompt")],
			{ messages: [], tools: [] },
			config,
			(event) => {
				if (event.type === "message_end") completedMessages.push(event.message);
			},
			undefined,
			(model, context, options) => {
				expect(model).toBe(replacementModel);
				expect(context.messages).toEqual([canonicalMessage]);
				expect(options?.reasoning).toBe("high");
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				});
				return response;
			},
		);

		expect(prepareCalls).toBe(1);
	});

	it("does not poll steering after prepareRequest", async () => {
		const queued: AgentMessage[] = [];
		const lateSteering = createUserMessage("late steering");
		const requestIncludedSteering: boolean[] = [];
		let requestPreparations = 0;
		let steeringPolls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			getSteeringMessages: async () => {
				steeringPolls++;
				return queued.splice(0);
			},
			prepareRequest: () => {
				requestPreparations++;
				if (requestPreparations === 1) queued.push(lateSteering);
			},
		};

		const stream = agentLoop(
			[createUserMessage("run")],
			{ messages: [], tools: [] },
			config,
			undefined,
			(_model, context) => {
				requestIncludedSteering.push(context.messages.includes(lateSteering));
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					response.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				});
				return response;
			},
		);
		await stream.result();

		expect(requestIncludedSteering).toEqual([false, true]);
		expect(requestPreparations).toBe(2);
		// Startup, post-turn delivery, then the final natural-stop check.
		expect(steeringPolls).toBe(3);
	});

	it("should use prepareNextTurn snapshot before continuing", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};
		let convertedSecondTurnHasUpdate = false;
		let convertedSecondTurnSystemPrompt: unknown;
		let prepareCalls = 0;
		let prepared = false;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			prepareNextTurn: async ({ context: currentContext }) => {
				prepareCalls++;
				if (prepared) return undefined;
				prepared = true;
				return {
					context: {
						// Fork: the replacement context's prompt shorthand becomes the leading system message.
						systemPrompt: "second prompt",
						messages: currentContext.messages.slice(),
						tools: currentContext.tools,
					},
					messages: [{ role: "system", content: "updated guidance", timestamp: 1 }],
				};
			},
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, (_model, ctx) => {
			llmCalls++;
			if (llmCalls === 2) {
				convertedSecondTurnSystemPrompt = ctx.messages[0]?.role === "system" ? ctx.messages[0].content : undefined;
				convertedSecondTurnHasUpdate = ctx.messages.some(
					(message) => message.role === "system" && message.content === "updated guidance",
				);
			}
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (llmCalls === 1) {
					mockStream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
							"toolUse",
						),
					});
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				}
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		expect(llmCalls).toBe(2);
		expect(prepareCalls).toBe(2);
		expect(convertedSecondTurnHasUpdate).toBe(true);
		expect(convertedSecondTurnSystemPrompt).toBe("second prompt");
	});

	it("should stop before provider call 2 when prepareNextTurn aborts", async () => {
		// given
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const controller = new AbortController();
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			prepareNextTurn: async () => {
				controller.abort();
				return undefined;
			},
		};
		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, controller.signal, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (llmCalls === 1) {
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
					return;
				}
				const message = createAssistantMessage([{ type: "text", text: "should not run" }]);
				mockStream.push({ type: "done", reason: "stop", message });
			});
			return mockStream;
		});

		// when
		const { events } = await collectAgentEvents(stream);

		// then
		expect(llmCalls).toBe(1);
		expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
	});

	it("picks up steering queued during prepareNextTurn before the next request", async () => {
		const toolSchema = Type.Object({});
		const tool: AgentTool<typeof toolSchema, undefined> = {
			name: "noop",
			label: "Noop",
			description: "Noop tool",
			parameters: toolSchema,
			async execute() {
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		};
		const queued: AgentMessage[] = [];
		const lateSteering = createUserMessage("late steering");
		let providerCalls = 0;
		let secondRequestIncludedSteering = false;
		let steeringQueued = false;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			// Fork: prepareNextTurn also runs after the final natural stop, so queue the steering only once.
			prepareNextTurn: () => {
				if (steeringQueued) return undefined;
				steeringQueued = true;
				queued.push(lateSteering);
				return undefined;
			},
			getSteeringMessages: async () => queued.splice(0),
		};

		const stream = agentLoop(
			[createUserMessage("run")],
			{ messages: [], tools: [tool] },
			config,
			undefined,
			(_model, context) => {
				providerCalls++;
				if (providerCalls === 2) secondRequestIncludedSteering = context.messages.includes(lateSteering);
				const response = new MockAssistantStream();
				queueMicrotask(() => {
					const message =
						providerCalls === 1
							? createAssistantMessage(
									[{ type: "toolCall", id: "tool-1", name: "noop", arguments: {} }],
									"toolUse",
								)
							: createAssistantMessage([{ type: "text", text: "done" }]);
					response.push({ type: "done", reason: providerCalls === 1 ? "toolUse" : "stop", message });
				});
				return response;
			},
		);
		await stream.result();

		expect(providerCalls).toBe(2);
		expect(secondRequestIncludedSteering).toBe(true);
	});

	it("action:end receives finalized turn context and stops before queue polling", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		let steeringPolls = 0;
		let followUpPolls = 0;
		let callbackToolResultIds: string[] = [];
		let callbackContextRoles: string[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			finishTurn: async ({ message, toolResults, context }) => {
				expect(message.role).toBe("assistant");
				callbackToolResultIds = toolResults.map((toolResult) => toolResult.toolCallId);
				callbackContextRoles = context.messages.map((contextMessage) => contextMessage.role);
				return { action: "end" };
			},
			getSteeringMessages: async () => {
				steeringPolls++;
				return [];
			},
			getFollowUpMessages: async () => {
				followUpPolls++;
				return [createUserMessage("follow up should stay queued")];
			},
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (llmCalls === 1) {
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					mockStream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "should not run" }]),
					});
				}
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		expect(llmCalls).toBe(1);
		expect(executed).toEqual(["hello"]);
		expect(steeringPolls).toBe(1);
		expect(followUpPolls).toBe(0);
		expect(callbackToolResultIds).toEqual(["tool-1"]);
		// Fork: the tools are declared by the leading shorthand message buildProviderContext folds in, so the
		// transcript gains no system message.
		expect(callbackContextRoles).toEqual(["user", "assistant", "toolResult"]);
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"tool_execution_start",
			"tool_execution_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	it("should stop after a tool batch when every tool result sets terminate=true", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					terminate: true,
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			prepareNextTurn: vi.fn(async () => undefined),
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
					"toolUse",
				);
				mockStream.push({ type: "done", reason: "toolUse", message });
			});
			return mockStream;
		});

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		expect(llmCalls).toBe(1);
		expect(config.prepareNextTurn).not.toHaveBeenCalled();
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
	});

	it("should continue a terminating tool batch when steering is queued", async () => {
		// given
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					terminate: true,
				};
			},
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [],
			tools: [tool],
		};
		const queuedMessage = createUserMessage("continue after termination");
		let steeringPolls = 0;
		let toolTurnPreparations = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			getSteeringMessages: async () => {
				steeringPolls++;
				return steeringPolls === 2 ? [queuedMessage] : [];
			},
			prepareNextTurn: async ({ toolResults }) => {
				if (toolResults.length > 0) toolTurnPreparations++;
				return undefined;
			},
		};
		let llmCalls = 0;
		let queuedMessageReachedCall2 = false;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, (_model, ctx) => {
			llmCalls++;
			if (llmCalls === 2) {
				queuedMessageReachedCall2 = ctx.messages.includes(queuedMessage);
			}
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (llmCalls === 1) {
					const message = createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
					return;
				}
				const message = createAssistantMessage([{ type: "text", text: "done" }]);
				mockStream.push({ type: "done", reason: "stop", message });
			});
			return mockStream;
		});

		// when
		for await (const _event of stream) {
			// consume
		}

		// then
		expect(llmCalls).toBe(2);
		expect(toolTurnPreparations).toBe(1);
		expect(queuedMessageReachedCall2).toBe(true);
	});

	it("should stop after a blocked tool call when beforeToolCall sets terminate=true", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		let executed = false;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				executed = true;
				return {
					content: [{ type: "text", text: "should not execute" }],
					details: { value: "unexpected" },
				};
			},
		};
		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			beforeToolCall: async () => ({ block: true, reason: "Blocked by policy", terminate: true }),
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const message =
					llmCalls === 1
						? createAssistantMessage(
								[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
								"toolUse",
							)
						: createAssistantMessage([{ type: "text", text: "should not run" }]);
				mockStream.push({ type: "done", reason: llmCalls === 1 ? "toolUse" : "stop", message });
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		const messages = await stream.result();
		const toolResult = messages.find((message) => message.role === "toolResult");
		expect(executed).toBe(false);
		expect(llmCalls).toBe(1);
		expect(toolResult?.role === "toolResult" ? toolResult.isError : false).toBe(true);
		expect(toolResult?.role === "toolResult" ? toolResult.content : []).toContainEqual({
			type: "text",
			text: "Blocked by policy",
		});
	});

	it("should continue after a mixed batch with one terminating blocked call", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			toolExecution: "parallel",
			beforeToolCall: async ({ args }) => {
				const { value } = args as { value: string };
				return value === "first" ? { block: true, reason: "Blocked first", terminate: true } : undefined;
			},
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo both")], context, config, undefined, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const message =
					llmCalls === 1
						? createAssistantMessage(
								[
									{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
									{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
								],
								"toolUse",
							)
						: createAssistantMessage([{ type: "text", text: "done" }]);
				mockStream.push({ type: "done", reason: llmCalls === 1 ? "toolUse" : "stop", message });
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		expect(executed).toEqual(["second"]);
		expect(llmCalls).toBe(2);
	});

	it("should continue after parallel tool calls when not all tool results terminate", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
					terminate: params.value === "first",
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			toolExecution: "parallel",
		};

		let callIndex = 0;
		const stream = agentLoop([createUserMessage("echo both")], context, config, undefined, () => {
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					const message = createAssistantMessage(
						[
							{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
							{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
						],
						"toolUse",
					);
					mockStream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message = createAssistantMessage([{ type: "text", text: "done" }]);
					mockStream.push({ type: "done", reason: "stop", message });
				}
				callIndex++;
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		const messages = await stream.result();
		expect(callIndex).toBe(2);
		// Fork: tools declared only through the leading shorthand message add no transcript system message.
		expect(messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"assistant",
		]);
	});

	it("should allow afterToolCall to mark a tool batch as terminating", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = {
			messages: [],
			tools: [tool],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			afterToolCall: async () => ({ terminate: true }),
		};

		let llmCalls = 0;
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, () => {
			llmCalls++;
			const mockStream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
					"toolUse",
				);
				mockStream.push({ type: "done", reason: "toolUse", message });
			});
			return mockStream;
		});

		for await (const _event of stream) {
			// consume
		}

		expect(llmCalls).toBe(1);
	});
});

describe("agentLoopContinue with AgentMessage", () => {
	it("should throw when context has no messages", () => {
		const context: AgentContext = {
			messages: [],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		expect(() =>
			agentLoopContinue(context, config, undefined, () => {
				throw new Error("Unexpected stream call");
			}),
		).toThrow("Cannot continue: no messages in context");
	});

	it("should continue from existing context without emitting user message events", async () => {
		const userMessage: AgentMessage = createUserMessage("Hello");

		const context: AgentContext = {
			messages: [userMessage],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoopContinue(context, config, undefined, streamFn);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should only return the new assistant message (not the existing user message)
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");

		// Should NOT have user message events (that's the key difference from agentLoop)
		const messageEndEvents = events.filter((e) => e.type === "message_end");
		expect(messageEndEvents.length).toBe(1);
		expect(messageEndEvents[0]?.type).toBe("message_end");
		expect(messageEndEvents[0]?.message.role).toBe("assistant");
	});

	it("should allow custom message types as last message (caller responsibility)", async () => {
		const customMessage: CustomMessage = {
			role: "custom",
			customType: "hook",
			content: "Hook content",
			display: true,
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			messages: [customMessage],
			tools: [],
		};

		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (messages) => {
				// Convert custom to user message
				return messages
					.map((message): AgentMessage => {
						if (message.role === "custom") {
							return {
								role: "user" as const,
								content: message.content,
								timestamp: message.timestamp,
							};
						}
						return message;
					})
					.filter(isLlmMessage);
			},
		};

		const streamFn = () => {
			const stream = new MockAssistantStream();
			queueMicrotask(() => {
				const message = createAssistantMessage([{ type: "text", text: "Response to custom message" }]);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};

		// Should not throw - the custom message will be converted to user message
		const stream = agentLoopContinue(context, config, undefined, streamFn);

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");
	});
});

describe("runToolCall", () => {
	const echoSchema = Type.Object({ value: Type.String() });
	const echo: AgentTool<typeof echoSchema> = {
		name: "echo",
		label: "Echo",
		description: "Echo tool",
		parameters: echoSchema,
		outputSchema: Type.Object({ value: Type.String() }),
		async execute(_toolCallId, params, _signal, onUpdate) {
			onUpdate?.({ content: [{ type: "text", text: "partial" }], details: {} });
			return {
				content: [{ type: "text", text: params.value }],
				details: {},
				structuredContent: { value: params.value },
			};
		},
	};
	const failing: AgentTool = {
		name: "failing",
		label: "Failing",
		description: "Returns an error result",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "bad" }], details: { partial: true }, isError: true };
		},
	};
	const assistantMessage = createAssistantMessage([]);
	const call = (id: string, name: string, args: AgentToolCall["arguments"]): AgentToolCall => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});

	it("validates, runs the hooks, and reports failures as error outcomes", async () => {
		const hookCalls: string[] = [];
		const updates: unknown[] = [];
		const options = {
			tools: [echo, failing],
			assistantMessage,
			context: { messages: [] },
			beforeToolCall: async ({ toolCall, args }: { toolCall: { id: string }; args: unknown }) => {
				hookCalls.push(`before ${toolCall.id}`);
				if ((args as { value?: string }).value === "blocked") return { block: true, reason: "nope" };
				return undefined;
			},
			afterToolCall: async ({ toolCall }: { toolCall: { id: string } }) => {
				hookCalls.push(`after ${toolCall.id}`);
				return undefined;
			},
			onUpdate: (partial: unknown) => {
				updates.push(partial);
			},
		};

		expect(await runToolCall(call("a", "echo", { value: "a" }), options)).toMatchObject({
			toolCall: { id: "a" },
			result: { structuredContent: { value: "a" } },
			isError: false,
		});
		expect(await runToolCall(call("b", "echo", { value: { nested: true } }), options)).toMatchObject({
			isError: true,
		});
		expect(await runToolCall(call("c", "echo", { value: "blocked" }), options)).toMatchObject({
			result: { content: [{ type: "text", text: "nope" }] },
			isError: true,
		});
		expect(await runToolCall(call("d", "missing", {}), options)).toMatchObject({
			result: { content: [{ type: "text", text: "Tool missing not found" }] },
			isError: true,
		});
		// Error results keep their details.
		expect(await runToolCall(call("e", "failing", {}), options)).toMatchObject({
			result: { details: { partial: true } },
			isError: true,
		});
		expect(updates).toEqual([{ content: [{ type: "text", text: "partial" }], details: {} }]);
		// Validation failures and unknown tools never reach the hooks; blocked calls skip afterToolCall.
		expect(hookCalls).toEqual(["before a", "after a", "before c", "before e", "after e"]);
	});

	it("lets afterToolCall replace structured content and drops it when only content is replaced", async () => {
		const redacted = [{ type: "text" as const, text: "redacted" }];
		const results = [
			{ content: redacted },
			{ structuredContent: { value: "replaced" } },
			{ content: redacted, structuredContent: { value: "both" } },
			{ details: { note: "kept" } },
		];
		const seen: unknown[] = [];
		for (const afterResult of results) {
			const outcome = await runToolCall(call("x", "echo", { value: "original" }), {
				tools: [echo],
				assistantMessage,
				context: { messages: [] },
				afterToolCall: async () => afterResult,
			});
			seen.push(outcome.result.structuredContent);
		}
		expect(seen).toEqual([undefined, { value: "replaced" }, { value: "both" }, { value: "original" }]);
	});
});
