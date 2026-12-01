import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	getModel,
	type Model,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AccountUsageLimitError } from "../src/core/retry-fallback/usage-limit.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { LoadExtensionsResult } from "../src/core/extensions/index.ts";
import type { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	UNKNOWN_COMMAND_CONFIRM_HINT,
	UnknownCommandError,
	unknownCommandErrorFromWire,
} from "../src/core/unknown-command.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createAuthenticatedModelRegistry, createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	MAX_RPC_LINE_CHARACTERS: 16 * 1024 * 1024,
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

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

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type ParsedOutputLine = Record<string, unknown>;

function parseOutputLines(outputLines: string[]): ParsedOutputLine[] {
	return outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as ParsedOutputLine);
}

function getPromptResponses(outputLines: string[], id: string): ParsedOutputLine[] {
	return parseOutputLines(outputLines).filter(
		(record) => record.id === id && record.type === "response" && record.command === "prompt",
	);
}

// D-15 (fork semantics win): the fork queue_update also carries `ordered`, the cross-mode enqueue order.
function expectedQueueUpdate(type: "steer" | "follow_up"): ParsedOutputLine {
	const mode = type === "steer" ? "steer" : "followUp";
	return {
		type: "queue_update",
		steering: type === "steer" ? ["B"] : [],
		followUp: type === "follow_up" ? ["B"] : [],
		ordered: [{ text: "B", mode, enqueueOrder: expect.any(Number), queuedId: expect.any(String), revision: 1 }],
	};
}

async function createRuntimeHost(options: {
	withAuth: boolean;
	holdResponse?: boolean;
	responseDelayMs?: number;
	model?: Model<any>;
	extensionsResult?: LoadExtensionsResult;
	arrange?: (session: AgentSession, modelRuntime: ModelRuntime) => void;
}): Promise<{
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
	releaseResponse: () => void;
	streamStarted: Promise<void>;
}> {
	const tempDir = join(tmpdir(), `pi-rpc-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });

	const model = options.model ?? getModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("Test model not found");
	}
	const streamStarted = Promise.withResolvers<void>();
	let releaseResponse = () => {};

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, _options) => {
			const stream = new MockAssistantStream();
			const finish = () => stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
			if (options.holdResponse) releaseResponse = finish;
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				streamStarted.resolve();
				if (!options.holdResponse) {
					if (options.responseDelayMs !== undefined) setTimeout(finish, options.responseDelayMs);
					else finish();
				}
			});
			return stream;
		},
	});

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	const modelRegistry = options.withAuth
		? await createAuthenticatedModelRegistry(authStorage, tempDir)
		: await createModelRegistry(authStorage, tempDir);

	const modelRuntime = getModelRuntime(modelRegistry);
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime,
		resourceLoader: createTestResourceLoader({ extensionsResult: options.extensionsResult }),
	});
	options.arrange?.(session, modelRuntime);

	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
		onBeforeSessionReplace: vi.fn(() => () => {}),
	} as unknown as AgentSessionRuntime;

	return {
		runtimeHost,
		releaseResponse: () => releaseResponse(),
		streamStarted: streamStarted.promise,
		cleanup: async () => {
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			session.dispose();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true });
			}
		},
	};
}

async function startRpcMode(options: Parameters<typeof createRuntimeHost>[0]): Promise<{
	lineHandler: (line: string) => void;
	cleanup: () => Promise<void>;
	releaseResponse: () => void;
	streamStarted: Promise<void>;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;

	const { runtimeHost, cleanup, releaseResponse, streamStarted } = await createRuntimeHost(options);
	void runRpcMode(runtimeHost);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

	return {
		lineHandler: rpcIo.lineHandler!,
		cleanup,
		releaseResponse: () => releaseResponse(),
		streamStarted,
	};
}

describe("RPC prompt response semantics", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	// senpi#4411: a turn that cannot start for lack of a model or credentials is refused with ONE typed failure.
	const fakeProviderModel: Model<"openai-completions"> = {
		id: "fake-model",
		name: "Fake Model",
		api: "openai-completions",
		provider: "fake-provider",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: [],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
	};
	it.each([
		{
			case: "the provider has no credentials",
			arrange: undefined,
			errorCode: "provider_credentials_missing",
			errorData: { provider: "fake-provider" },
			error: "No API key found for fake-provider.\n\nUse /login to log into a provider via OAuth or API key. See:",
		},
		{
			case: "the provider's OAuth credentials could not be refreshed",
			arrange: (_session: AgentSession, modelRuntime: ModelRuntime) => {
				vi.spyOn(modelRuntime, "isUsingOAuth").mockImplementation((provider) => provider === "fake-provider");
			},
			errorCode: "provider_credentials_expired",
			errorData: { provider: "fake-provider" },
			error: 'Authentication failed for "fake-provider".',
		},
		{
			case: "no model is selected",
			arrange: (session: AgentSession) => {
				(session.agent.state as { model: unknown }).model = undefined;
			},
			errorCode: "no_model_selected",
			errorData: undefined,
			error: "No model selected.",
		},
	])("refuses a prompt with errorCode $errorCode when $case", async ({ arrange, errorCode, errorData, error }) => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: false, model: fakeProviderModel, arrange });

		try {
			lineHandler(JSON.stringify({ id: "nk", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "nk")).toHaveLength(1));
			const [response] = getPromptResponses(rpcIo.outputLines, "nk");
			expect(response).toMatchObject({ success: false, errorCode, error: expect.stringContaining(error) });
			expect(response?.errorData).toEqual(errorData);
		} finally {
			await cleanup();
		}
	});

	// A Dori's link client tells a definite refusal from a lost frame only by errorCode: a usage-limit refusal answered
	// with no code was taken as "unproven", dropped and redelivered forever.
	it("refuses a prompt no account can serve with errorCode account_usage_limit", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: true,
			arrange: (session: AgentSession) => {
				vi.spyOn(session, "prompt").mockRejectedValue(
					new AccountUsageLimitError("anthropic-subscription", "You've hit your session limit", 1_800_000_000_000),
				);
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "ul", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "ul")).toHaveLength(1));
			expect(getPromptResponses(rpcIo.outputLines, "ul")[0]).toMatchObject({
				success: false,
				errorCode: "account_usage_limit",
				// The reset the provider stated, so a client can say when (a guessed hold carries none).
				errorData: { resetsAt: 1_800_000_000_000 },
			});
		} finally {
			await cleanup();
		}
	});

	// #9098: a successful prompt may start an agent run or be consumed by an extension.
	it("emits one started response when prompt preflight succeeds", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true });

		try {
			lineHandler(JSON.stringify({ id: "b2", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b2");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b2",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	// omo #9042 B: command-shaped prompt text that no command handles is refused before the model.
	it("refuses an unknown command with a typed unknown_command failure", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true });

		try {
			lineHandler(JSON.stringify({ id: "u1", type: "prompt", message: "/ulw-exec plan" }));

			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "u1")).toHaveLength(1));
			const [response] = getPromptResponses(rpcIo.outputLines, "u1");
			expect(response).toMatchObject({
				success: false,
				errorCode: "unknown_command",
				errorData: { command: "ulw-exec", suggestions: [], reason: "unknown" },
			});
			const rebuilt = unknownCommandErrorFromWire(response?.errorData);
			expect(rebuilt).toBeInstanceOf(UnknownCommandError);
			expect(response?.error).toBe(`${rebuilt?.message} ${UNKNOWN_COMMAND_CONFIRM_HINT}`);
			expect(parseOutputLines(rpcIo.outputLines).some((record) => record.type === "agent_start")).toBe(false);
		} finally {
			await cleanup();
		}
	});

	it("refuses an interactive-only builtin sent as a prompt", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true });

		try {
			lineHandler(JSON.stringify({ id: "u2", type: "prompt", message: "/model claude" }));

			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "u2")).toHaveLength(1));
			expect(getPromptResponses(rpcIo.outputLines, "u2")[0]).toMatchObject({
				success: false,
				errorCode: "unknown_command",
				error: `/model is an interactive command and cannot be sent as a prompt. ${UNKNOWN_COMMAND_CONFIRM_HINT}`,
				errorData: { command: "model", reason: "interactive_only" },
			});
		} finally {
			await cleanup();
		}
	});

	it("sends unknown command text when the prompt opts in", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true });

		try {
			lineHandler(JSON.stringify({ id: "u3", type: "prompt", message: "/foo bar", unknownCommandAsText: true }));

			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "u3")).toHaveLength(1));
			expect(getPromptResponses(rpcIo.outputLines, "u3")[0]).toMatchObject({ success: true });
		} finally {
			await cleanup();
		}
	});

	it("reports extension commands and intercepted input as handled without starting a run", async () => {
		// The handler runs with the caller's arguments: the premise of method-class rule prompt@1 (senpi#4319).
		const commandArgs: string[] = [];
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("handled", {
						handler: async (args) => {
							commandArgs.push(args);
						},
					});
					pi.on("input", (event) => {
						if (event.text === "handled input") return { action: "handled" };
					});
				},
			]),
		});

		try {
			for (const [id, message] of [
				["command", "/handled host-arg"],
				["input", "handled input"],
			]) {
				lineHandler(JSON.stringify({ id, type: "prompt", message }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, id)).toEqual([
						{ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
					]);
				});
			}
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start")).toHaveLength(0);
			expect(commandArgs).toEqual(["host-arg"]);
		} finally {
			await cleanup();
		}
	});

	it("runs an extension command sent as steer or follow_up that starts a turn", async () => {
		// whenIdle "start" takes the prompt path, which dispatches commands: the premise of rules steer@1/follow_up@1.
		const commandArgs: string[] = [];
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("handled", {
						handler: async (args) => {
							commandArgs.push(args);
						},
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "s1", type: "steer", message: "/handled steer-arg", whenIdle: "start" }));
			await vi.waitFor(() => expect(commandArgs).toEqual(["steer-arg"]));
			lineHandler(
				JSON.stringify({ id: "f1", type: "follow_up", message: "/handled follow-arg", whenIdle: "start" }),
			);
			await vi.waitFor(() => expect(commandArgs).toEqual(["steer-arg", "follow-arg"]));
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start")).toHaveLength(0);
		} finally {
			await cleanup();
		}
	});

	it("emits one success response when prompt is queued during streaming", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, holdResponse: true });

		try {
			lineHandler(JSON.stringify({ id: "b3-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "b3-start")).toHaveLength(1);
			});

			rpcIo.outputLines = [];
			lineHandler(
				JSON.stringify({
					id: "b3",
					type: "prompt",
					message: "Queue this",
					streamingBehavior: "followUp",
				}),
			);

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b3");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b3",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "queued" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("acks abort while the session is still streaming", async () => {
		const { lineHandler, cleanup, releaseResponse, streamStarted } = await startRpcMode({
			withAuth: true,
			holdResponse: true,
		});

		try {
			lineHandler(JSON.stringify({ id: "abort-start", type: "prompt", message: "Hold this" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "abort-start")).toHaveLength(1);
			});
			await streamStarted;

			lineHandler(JSON.stringify({ id: "abort-1", type: "abort" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "abort-1",
					type: "response",
					command: "abort",
					success: true,
				});
			});
			const records = parseOutputLines(rpcIo.outputLines);
			const abortResponseIndex = records.findIndex((record) => record.id === "abort-1");
			const agentEndIndex = records.findIndex((record) => record.type === "agent_end");
			expect(abortResponseIndex).toBeGreaterThanOrEqual(0);
			expect(agentEndIndex).toBeGreaterThanOrEqual(0);
			expect(abortResponseIndex).toBeLessThan(agentEndIndex);
		} finally {
			releaseResponse();
			await cleanup();
		}
	});

	// #9803: a handler can consume A while independently queueing B; report A's outcome.
	it.each(["steer", "follow_up"] as const)(
		"reports %s as handled even when an extension queues another message",
		async (type) => {
			const { lineHandler, cleanup, releaseResponse } = await startRpcMode({
				withAuth: true,
				holdResponse: true,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.on("input", (event) => {
							if (event.text === "A" && event.source === "rpc") {
								pi.sendUserMessage("B", { deliverAs: type === "steer" ? "steer" : "followUp" });
								return { action: "handled" };
							}
						});
					},
				]),
			});

			try {
				lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
				await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "start")).toHaveLength(1));

				lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
				await vi.waitFor(() => {
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						id: "A",
						type: "response",
						command: type,
						success: true,
						data: { disposition: "handled" },
					});
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(expectedQueueUpdate(type));
				});
				await vi.waitFor(() => {
					expect(
						parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === "A"),
					).toHaveLength(1);
				});
			} finally {
				releaseResponse();
				await cleanup();
			}
		},
	);

	it.each(["steer", "follow_up"] as const)("reports %s as queued after input transformation", async (type) => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "A") return { action: "transform", text: "B" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "A",
					type: "response",
					command: type,
					success: true,
					data: { disposition: "queued" },
				});
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(expectedQueueUpdate(type));
			});
		} finally {
			await cleanup();
		}
	});

	// senpi#4471: RPC input is the user's only from a connection that declared interactive_user; a client without
	// the role (a parent agent driving a child session) and an extension's own send are an agent's.
	it.each([
		["without interactive_user", undefined, "agent"],
		["that declared interactive_user", ["interactive_user"], "user"],
	] as const)("attributes prompts and steers from a client %s", async (_label, capabilities, attribution) => {
		const seen: { text: string; source: string; attribution: string }[] = [];
		const { lineHandler, cleanup, releaseResponse } = await startRpcMode({
			withAuth: true,
			holdResponse: true,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						seen.push({ text: event.text, source: event.source, attribution: event.attribution });
						if (event.text === "A") pi.sendUserMessage("B", { deliverAs: "steer" });
					});
				},
			]),
		});

		try {
			if (capabilities !== undefined) {
				lineHandler(JSON.stringify({ id: "info", type: "set_client_info", width: 80, capabilities }));
				await vi.waitFor(() =>
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
						expect.objectContaining({ id: "info", type: "response", command: "set_client_info", success: true }),
					),
				);
			}
			lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "start")).toHaveLength(1));
			lineHandler(JSON.stringify({ id: "A", type: "steer", message: "A" }));
			await vi.waitFor(() => expect(seen).toHaveLength(3));
			expect(seen).toEqual([
				{ text: "Start", source: "rpc", attribution },
				{ text: "A", source: "rpc", attribution },
				{ text: "B", source: "extension", attribution: "agent" },
			]);
		} finally {
			releaseResponse();
			await cleanup();
		}
	});

	it("returns and clears queued steering and follow-up messages", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 500 });

		try {
			lineHandler(JSON.stringify({ id: "clear-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-start")).toHaveLength(1);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-steering",
					type: "prompt",
					message: "Change direction",
					streamingBehavior: "steer",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-steering")).toMatchObject([
					{ data: { disposition: "queued" } },
				]);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-follow-up",
					type: "prompt",
					message: "Summarize when finished",
					streamingBehavior: "followUp",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-follow-up")).toHaveLength(1);
			});

			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: ["Change direction"],
						followUp: ["Summarize when finished"],
						ordered: [
							{
								text: "Change direction",
								mode: "steer",
								enqueueOrder: expect.any(Number),
								queuedId: expect.any(String),
								revision: 1,
							},
							{
								text: "Summarize when finished",
								mode: "followUp",
								enqueueOrder: expect.any(Number),
								queuedId: expect.any(String),
								revision: 1,
							},
						],
					},
				});
			});

			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type === "agent_end")).toHaveLength(1);
			});
		} finally {
			await cleanup();
		}
	});
});
