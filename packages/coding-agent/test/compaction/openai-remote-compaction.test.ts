import { type AssistantMessage, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_COMPACTION_SETTINGS } from "../../src/core/compaction/index.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import {
	buildOpenAiRemoteCompactionResult,
	buildOpenAiResponsesStreamCompactionResult,
	createOpenAiRemoteCompactionRequest,
	createOpenAiResponsesStreamCompactionPayload,
	OPENAI_REMOTE_COMPACTION_SCHEMA,
	rewriteOpenAiPayloadWithRemoteCompaction,
	runOpenAiRemoteCompaction,
} from "../../src/core/extensions/builtin/compaction/openai-remote.ts";
import type { SessionBeforeCompactEvent } from "../../src/core/extensions/types.ts";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
} from "../../src/core/messages.ts";
import type { SessionEntry, SessionMessageEntry } from "../../src/core/session-manager.ts";
import { createHarness } from "../suite/harness.ts";
import { OPENAI_NATIVE_LEGACY_MODEL as OPENAI_MODEL } from "./openai-remote-test-models.ts";

function messageEntry(id: string, parentId: string | null, message: SessionMessageEntry["message"]): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(1_775_000_000_000 + id.length).toISOString(),
		message,
	};
}

function openAiBranch(): SessionEntry[] {
	return [
		{
			type: "model_change",
			id: "model",
			parentId: null,
			timestamp: new Date(1_775_000_000_000).toISOString(),
			provider: "openai",
			modelId: "gpt-5.4",
		},
		messageEntry("u1", "model", {
			role: "user",
			content: [{ type: "text", text: "Please inspect the build." }],
			timestamp: 1,
		}),
		messageEntry("a1", "u1", {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			content: [
				{
					type: "text",
					text: "I will inspect it.",
					textSignature: JSON.stringify({ v: 1, id: "msg_1", phase: "commentary" }),
				},
				{ type: "toolCall", id: "call_build|fc_build", name: "bash", arguments: { cmd: "npm test" } },
			],
			usage: {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		}),
		messageEntry("t1", "a1", {
			role: "toolResult",
			toolCallId: "call_build|fc_build",
			toolName: "bash",
			content: [{ type: "text", text: "Tests passed." }],
			isError: false,
			timestamp: 3,
		}),
		messageEntry("u2", "t1", {
			role: "user",
			content: [{ type: "text", text: "Great. Commit it." }],
			timestamp: 4,
		}),
	];
}

function compactionEvent(branchEntries: SessionEntry[]): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		reason: "threshold",
		willRetry: true,
		requestId: "remote-test-request",
		preparation: {
			firstKeptEntryId: "u2",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 1234,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: DEFAULT_COMPACTION_SETTINGS,
		},
		branchEntries,
		signal: new AbortController().signal,
	};
}

describe("OpenAI remote compaction", () => {
	// oh-my-openagent#10775: compaction must not replace the provider's prefix affinity with a session id.
	it("preserves the stable provider key in stream compaction", () => {
		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "sys",
			branchEntries: openAiBranch(),
			tokensBefore: 1234,
			sessionId: "session-one",
		});
		expect(request).toBeDefined();
		if (request === undefined) throw new Error("Missing compaction request");
		const payload = createOpenAiResponsesStreamCompactionPayload(
			{
				model: OPENAI_MODEL.id,
				prompt_cache_key: "stable-provider-prefix",
				input: [],
			},
			request,
		);
		expect(payload).toHaveProperty("prompt_cache_key", "stable-provider-prefix");
	});

	it("derives stable compact endpoint keys independently of sessions", () => {
		const requests = ["session-one", "session-two"].map((sessionId) =>
			createOpenAiRemoteCompactionRequest({
				model: OPENAI_MODEL,
				systemPrompt: "sys",
				branchEntries: openAiBranch(),
				tokensBefore: 1234,
				sessionId,
			}),
		);
		expect(requests[0]?.body.prompt_cache_key).toEqual(requests[1]?.body.prompt_cache_key);
		expect(requests[0]?.body.prompt_cache_key).toEqual(expect.stringMatching(/^.{1,64}$/));
	});

	it("builds a compact request from a fully OpenAI-native branch", () => {
		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: openAiBranch(),
			tokensBefore: 1234,
			serviceTier: "priority" as const,
		});

		expect(request?.body.model).toBe("gpt-5.4");
		expect(request?.body.instructions).toBe("You are senpi.");
		expect(request?.body.service_tier).toBe("priority");
		expect(request?.body.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "Please inspect the build." }] },
			{
				type: "message",
				role: "assistant",
				status: "completed",
				id: "msg_1",
				phase: "commentary",
				content: [{ type: "output_text", text: "I will inspect it.", annotations: [] }],
			},
			{
				type: "function_call",
				id: "fc_build",
				call_id: "call_build",
				name: "bash",
				arguments: '{"cmd":"npm test"}',
			},
			{ type: "function_call_output", call_id: "call_build", output: "Tests passed." },
			{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
		]);
	});

	it("omits the sentinel id when replaying a custom tool call as a function call", () => {
		// Custom tool calls are stored with the "<call_id>|custom" id sentinel
		// (processResponsesStream). The Responses API rejects any function_call
		// item id not beginning with "fc", so the remote-compaction replay must
		// omit the sentinel instead of failing the whole compaction request.
		const branch: SessionEntry[] = [
			{
				type: "model_change",
				id: "model",
				parentId: null,
				timestamp: new Date(1_775_000_000_000).toISOString(),
				provider: "openai",
				modelId: "gpt-5.4",
			},
			messageEntry("u1", "model", {
				role: "user",
				content: [{ type: "text", text: "Patch it." }],
				timestamp: 1,
			}),
			messageEntry("a1", "u1", {
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				content: [
					{
						type: "toolCall",
						id: "call_patch|custom",
						name: "apply_patch",
						arguments: { input: "*** Begin Patch\n*** End Patch" },
					},
				],
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			}),
			messageEntry("t1", "a1", {
				role: "toolResult",
				toolCallId: "call_patch|custom",
				toolName: "apply_patch",
				content: [{ type: "text", text: "patch applied" }],
				isError: false,
				timestamp: 3,
			}),
		];

		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});

		expect(request?.body.input).toContainEqual({
			type: "function_call",
			call_id: "call_patch",
			name: "apply_patch",
			arguments: JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
		});
		expect(request?.body.input).toContainEqual({
			type: "function_call_output",
			call_id: "call_patch",
			output: "patch applied",
		});
	});

	it("builds a Codex-style Responses WebSocket compaction payload", () => {
		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: openAiBranch(),
			tokensBefore: 1234,
			sessionId: "session-1",
			serviceTier: "priority",
		});

		expect(request).toBeDefined();
		if (!request) return;

		const payload = createOpenAiResponsesStreamCompactionPayload(
			{
				model: "gpt-5.4",
				input: [{ role: "developer", content: "current system prompt" }],
				prompt_cache_key: "provider-prefix",
				stream: true,
			},
			request,
		);

		expect(payload).toMatchObject({
			model: "gpt-5.4",
			prompt_cache_key: "provider-prefix",
			service_tier: "priority",
			input: [
				{ role: "developer", content: "current system prompt" },
				{ role: "user", content: [{ type: "input_text", text: "Please inspect the build." }] },
				{
					type: "message",
					role: "assistant",
					status: "completed",
					id: "msg_1",
					phase: "commentary",
					content: [{ type: "output_text", text: "I will inspect it.", annotations: [] }],
				},
				{
					type: "function_call",
					id: "fc_build",
					call_id: "call_build",
					name: "bash",
					arguments: '{"cmd":"npm test"}',
				},
				{ type: "function_call_output", call_id: "call_build", output: "Tests passed." },
				{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
				{ type: "context_compaction" },
			],
			stream: true,
		});
	});

	it("uses the Responses WebSocket compaction route before the compact endpoint", async () => {
		const emitted: unknown[] = [];
		const capturedPayloads: unknown[] = [];
		const ctx = {
			model: OPENAI_MODEL,
			serviceTier: "priority" as const,
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key" }),
			},
			sessionManager: { getSessionId: () => "session-1" },
			getSystemPrompt: () => "You are senpi.",
		};

		const result = await runOpenAiRemoteCompaction(
			ctx,
			compactionEvent(openAiBranch()),
			(event) => emitted.push(event),
			{
				fetch: async () => {
					throw new Error("compact endpoint should not be called when websocket compaction succeeds");
				},
				now: () => 1_775_000_001_000,
				streamRunner: (_model, _context, options) => ({
					result: async () => {
						const payload = await options.onPayload?.(
							{
								model: "gpt-5.4",
								input: [{ role: "developer", content: "current system prompt" }],
								stream: true,
							},
							OPENAI_MODEL,
						);
						capturedPayloads.push(payload);
						return {
							role: "assistant",
							api: "openai-responses",
							provider: "openai",
							model: "gpt-5.4",
							responseId: "resp_ws_compact",
							content: [
								{
									type: "providerNative",
									subtype: "context_compaction",
									raw: { type: "context_compaction", encrypted_content: "encrypted-websocket-summary" },
								},
							],
							usage: {
								input: 1000,
								output: 50,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 1050,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: 1_775_000_001_000,
						} satisfies AssistantMessage;
					},
				}),
			},
		);

		expect(result?.details.transport).toBe("websocket");
		expect(capturedPayloads).toHaveLength(1);
		expect(capturedPayloads[0]).toMatchObject({
			service_tier: "priority",
			input: expect.arrayContaining([{ type: "context_compaction" }]),
		});
		expect(emitted).toMatchObject([
			{ action: "remote_started", transport: "websocket" },
			{ action: "remote_completed", transport: "websocket" },
		]);
	});

	it("runs the direct compact endpoint through the final extension request pipeline", async () => {
		const rawSecret = "REMOTE_COMPACTION_RAW_SECRET";
		const redactedSecret = "REMOTE_COMPACTION_REDACTED";
		const stages: string[] = [];
		let capturedBody: unknown;
		let capturedHeaders: Headers | undefined;
		const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			stages.push("fetch");
			capturedBody = JSON.parse(String(init?.body));
			capturedHeaders = new Headers(init?.headers);
			return new Response(
				JSON.stringify({
					id: "resp_compact_extension_pipeline",
					created_at: 1_775_000_001,
					object: "response.compaction",
					output: [{ type: "compaction", encrypted_content: "encrypted-summary" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const harness = await createHarness({
			api: "openai-responses",
			provider: "openai",
			models: [
				{ id: OPENAI_MODEL.id, contextWindow: OPENAI_MODEL.contextWindow, maxTokens: OPENAI_MODEL.maxTokens },
			],
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => compactionExtension(pi, { fetch: fetchMock }),
				(pi) => {
					pi.on("context", (event) => {
						stages.push("context-redact");
						return {
							messages: event.messages.map((message) => {
								if (message.role !== "user" || typeof message.content === "string") return message;
								return {
									...message,
									content: message.content.map((part) =>
										part.type === "text"
											? { ...part, text: part.text.replaceAll(rawSecret, redactedSecret) }
											: part,
									),
								};
							}),
						};
					});
					pi.on("context", () => {
						stages.push("context-final");
					});
					pi.on("before_provider_request", (event) => {
						stages.push("payload");
						return { ...(event.payload as Record<string, unknown>), extension_request_hook: "applied" };
					});
					pi.on("before_provider_headers", (event) => {
						stages.push("headers");
						event.headers["x-compaction-request-hook"] = "applied";
					});
				},
			],
		});

		try {
			await harness.session.bindExtensions({});
			const model = harness.getModel();
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `persisted ${rawSecret}` }],
				timestamp: 1,
			});
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage("persisted assistant"),
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: 2,
			});
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "retain this turn" }],
				timestamp: 3,
			});
			harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;

			await harness.session.compact();

			expect(JSON.stringify(await harness.sessionManager.getEntries())).toContain(rawSecret);
			expect(fetchMock).toHaveBeenCalledOnce();
			const outgoing = JSON.stringify(capturedBody);
			expect(outgoing).toContain(redactedSecret);
			expect(outgoing).not.toContain(rawSecret);
			expect(capturedBody).toMatchObject({ extension_request_hook: "applied" });
			expect(capturedHeaders?.get("x-compaction-request-hook")).toBe("applied");
			expect(stages).toEqual(["context-redact", "context-final", "headers", "payload", "fetch"]);
		} finally {
			harness.cleanup();
		}
	});

	it("rejects an invalid downstream compact request replacement before it reaches the network", async () => {
		const compactOnlyModel = {
			...OPENAI_MODEL,
			baseUrl: "https://ccapi.example.com/v1",
			compat: { ...OPENAI_MODEL.compat, supportsWebSocket: false },
		} satisfies Model<"openai-responses">;
		const emitted: unknown[] = [];
		const originalPayloads: unknown[] = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("an invalid replacement must not reach the compact endpoint");
		});

		const result = await runOpenAiRemoteCompaction(
			{
				model: compactOnlyModel,
				serviceTier: undefined,
				modelRegistry: {
					getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key" }),
				},
				sessionManager: { getSessionId: () => "session-1" },
				getSystemPrompt: () => "You are senpi.",
				prepareProviderRequest: async (messages) => ({
					messages,
					transformPayload: async (payload) => {
						originalPayloads.push(payload);
						// This is the replacement returned by a downstream
						// before_provider_request handler. It is not an OpenAiCompactBody.
						return { model: 42, input: "not-an-input-array" };
					},
					transformHeaders: async (headers) => headers,
				}),
			},
			compactionEvent(openAiBranch()),
			(event) => emitted.push(event),
			{ fetch: fetchMock },
		);

		expect(originalPayloads).toHaveLength(1);
		expect(JSON.stringify(originalPayloads[0])).toContain("Please inspect the build.");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result).toBeUndefined();
		expect(emitted).toContainEqual(
			expect.objectContaining({
				action: "remote_fallback",
				reason: "invalid-compact-request-payload",
				transport: "compact-endpoint",
			}),
		);
	});

	it("falls back when the compact endpoint does not respond before the remote timeout", async () => {
		const emitted: unknown[] = [];
		const compactOnlyModel = {
			...OPENAI_MODEL,
			baseUrl: "https://ccapi.example.com/v1",
			compat: { ...OPENAI_MODEL.compat, supportsWebSocket: false },
		} satisfies Model<"openai-responses">;
		const ctx = {
			model: compactOnlyModel,
			serviceTier: undefined,
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key" }),
			},
			sessionManager: { getSessionId: () => "session-1" },
			getSystemPrompt: () => "You are senpi.",
		};

		const result = await runOpenAiRemoteCompaction(
			ctx,
			compactionEvent(openAiBranch()),
			(event) => emitted.push(event),
			{
				fetch: (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(new Error("fetch aborted")), { once: true });
					}),
				remoteTimeoutMs: 1,
			},
		);

		expect(result).toBeUndefined();
		expect(emitted).toMatchObject([
			{ action: "remote_started", transport: "compact-endpoint" },
			{
				action: "remote_fallback",
				transport: "compact-endpoint",
				reason: "remote-compaction-timeout",
			},
		]);
	});

	it("degrades a non-OpenAI assistant message into replayable input items", () => {
		const branch = openAiBranch();
		branch.splice(
			2,
			1,
			messageEntry("anthropic", "u1", {
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-7",
				content: [
					{ type: "thinking", thinking: "claude reasoned here", thinkingSignature: "sig_anthropic" },
					{ type: "text", text: "not native" },
				],
				usage: {
					input: 10,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 12,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			}),
		);

		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});

		expect(request).toBeDefined();
		expect(request?.body.input).toContainEqual({
			type: "message",
			role: "assistant",
			status: "completed",
			id: expect.any(String),
			content: [{ type: "output_text", text: "not native", annotations: [] }],
		});
		// Foreign thinking blocks have no OpenAI reasoning item and are skipped.
		expect(JSON.stringify(request?.body.input)).not.toContain("claude reasoned here");
	});

	it("converts bash execution messages to user text instead of bailing", () => {
		const branch = [
			...openAiBranch(),
			messageEntry("bash1", "u2", {
				role: "bashExecution",
				command: "ls",
				output: "file.txt",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 5,
			}),
		];

		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});

		expect(request?.body.input).toContainEqual({
			role: "user",
			content: [{ type: "input_text", text: "Ran `ls`\n```\nfile.txt\n```" }],
		});
	});

	it("degrades a prior local compaction entry into a summary user message", () => {
		const branch: SessionEntry[] = [
			...openAiBranch(),
			{
				type: "compaction",
				id: "localcompact",
				parentId: "u2",
				timestamp: new Date(1_775_000_002_000).toISOString(),
				summary: "local summary text",
				firstKeptEntryId: "u2",
				tokensBefore: 500,
				fromHook: true,
			},
			messageEntry("u3", "localcompact", {
				role: "user",
				content: [{ type: "text", text: "after local compaction" }],
				timestamp: 6,
			}),
		];

		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});

		expect(request).toBeDefined();
		expect(request?.body.input).toContainEqual({
			role: "user",
			content: [
				{
					type: "input_text",
					text: `${COMPACTION_SUMMARY_PREFIX}local summary text${COMPACTION_SUMMARY_SUFFIX}`,
				},
			],
		});
		expect(request?.body.input).toContainEqual({
			role: "user",
			content: [{ type: "input_text", text: "after local compaction" }],
		});
	});

	it("includes branch summary and custom message entries as user text", () => {
		const branch: SessionEntry[] = [
			...openAiBranch(),
			{
				type: "branch_summary",
				id: "bs1",
				parentId: "u2",
				timestamp: new Date(1_775_000_002_000).toISOString(),
				fromId: "u1",
				summary: "branch work",
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: "bs1",
				timestamp: new Date(1_775_000_003_000).toISOString(),
				customType: "note",
				content: "remember this",
				display: false,
			},
		];

		const request = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});

		expect(request).toBeDefined();
		expect(request?.body.input).toContainEqual({
			role: "user",
			content: [{ type: "input_text", text: `${BRANCH_SUMMARY_PREFIX}branch work${BRANCH_SUMMARY_SUFFIX}` }],
		});
		expect(request?.body.input).toContainEqual({
			role: "user",
			content: [{ type: "input_text", text: "remember this" }],
		});
	});

	it("renders image tool results as structured output for image-capable models and text fallback otherwise", () => {
		const branch: SessionEntry[] = [
			{
				type: "model_change",
				id: "model",
				parentId: null,
				timestamp: new Date(1_775_000_000_000).toISOString(),
				provider: "openai",
				modelId: "gpt-5.4",
			},
			messageEntry("u1", "model", {
				role: "user",
				content: [{ type: "text", text: "look at this" }],
				timestamp: 1,
			}),
			messageEntry("t1", "u1", {
				role: "toolResult",
				toolCallId: "call_shot|fc_shot",
				toolName: "read",
				content: [
					{ type: "text", text: "screenshot follows" },
					{ type: "image", mimeType: "image/png", data: "QUJD" },
				],
				isError: false,
				timestamp: 2,
			}),
		];

		const imageCapable = createOpenAiRemoteCompactionRequest({
			model: OPENAI_MODEL,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});
		expect(imageCapable?.body.input).toContainEqual({
			type: "function_call_output",
			call_id: "call_shot",
			output: [
				{ type: "input_text", text: "screenshot follows" },
				{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,QUJD" },
			],
		});

		const textOnlyModel = { ...OPENAI_MODEL, input: ["text"] } as typeof OPENAI_MODEL;
		const textOnly = createOpenAiRemoteCompactionRequest({
			model: textOnlyModel,
			systemPrompt: "You are senpi.",
			branchEntries: branch,
			tokensBefore: 1234,
		});
		expect(textOnly?.body.input).toContainEqual({
			type: "function_call_output",
			call_id: "call_shot",
			output: "screenshot follows",
		});

		const imageOnlyBranch: SessionEntry[] = [
			branch[0]!,
			messageEntry("t2", "model", {
				role: "toolResult",
				toolCallId: "call_pic|fc_pic",
				toolName: "read",
				content: [{ type: "image", mimeType: "image/png", data: "QUJD" }],
				isError: false,
				timestamp: 3,
			}),
		];
		const imageOnly = createOpenAiRemoteCompactionRequest({
			model: textOnlyModel,
			systemPrompt: "You are senpi.",
			branchEntries: imageOnlyBranch,
			tokensBefore: 1234,
		});
		expect(imageOnly?.body.input).toContainEqual({
			type: "function_call_output",
			call_id: "call_pic",
			output: "(see attached image)",
		});
	});

	it("runs remote compaction for a mixed-provider branch when the current model supports it", async () => {
		const branch = openAiBranch();
		branch.splice(
			2,
			1,
			messageEntry("anthropic", "u1", {
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-7",
				content: [{ type: "text", text: "not native" }],
				usage: {
					input: 10,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 12,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			}),
		);

		const emitted: unknown[] = [];
		const capturedBodies: unknown[] = [];
		const compactOnlyModel = {
			...OPENAI_MODEL,
			baseUrl: "https://ccapi.example.com/v1",
			compat: { ...OPENAI_MODEL.compat, supportsWebSocket: false },
		} satisfies Model<"openai-responses">;
		const ctx = {
			model: compactOnlyModel,
			serviceTier: undefined,
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key" }),
			},
			sessionManager: { getSessionId: () => "session-1" },
			getSystemPrompt: () => "You are senpi.",
		};

		const result = await runOpenAiRemoteCompaction(ctx, compactionEvent(branch), (event) => emitted.push(event), {
			fetch: async (_url, init) => {
				capturedBodies.push(JSON.parse(String(init?.body)));
				return new Response(
					JSON.stringify({
						id: "resp_compact_mixed",
						created_at: 1_775_000_002,
						object: "response.compaction",
						output: [
							{
								type: "message",
								id: "u1_remote",
								role: "user",
								content: [{ type: "input_text", text: "Please inspect the build." }],
							},
							{ type: "compaction", id: "cmp_mixed", encrypted_content: "encrypted-mixed" },
						],
						usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		});

		expect(result?.details.schema).toBe(OPENAI_REMOTE_COMPACTION_SCHEMA);
		expect(emitted).toMatchObject([
			{ action: "remote_started", transport: "compact-endpoint" },
			{ action: "remote_completed", transport: "compact-endpoint" },
		]);
		expect(capturedBodies).toHaveLength(1);
		expect((capturedBodies[0] as { input: unknown[] }).input).toContainEqual({
			type: "message",
			role: "assistant",
			status: "completed",
			id: expect.any(String),
			content: [{ type: "output_text", text: "not native", annotations: [] }],
		});
	});

	it("rewrites provider payloads when post-compaction history is not OpenAI-native", () => {
		const remoteResult = buildOpenAiRemoteCompactionResult({
			model: OPENAI_MODEL,
			firstKeptEntryId: "u2",
			tokensBefore: 1234,
			requestInputItemCount: 5,
			response: {
				id: "resp_compact",
				created_at: 1_775_000_001,
				object: "response.compaction",
				output: [
					{
						type: "message",
						id: "u1_remote",
						role: "user",
						content: [{ type: "input_text", text: "Please inspect the build." }],
					},
					{ type: "compaction", id: "cmp_1", encrypted_content: "encrypted-summary" },
				],
			},
		});
		const branchWithMixedTail: SessionEntry[] = [
			...openAiBranch(),
			{
				type: "compaction",
				id: "compact",
				parentId: "u2",
				timestamp: new Date(1_775_000_002_000).toISOString(),
				summary: remoteResult.summary,
				firstKeptEntryId: remoteResult.firstKeptEntryId,
				tokensBefore: remoteResult.tokensBefore,
				details: remoteResult.details,
				fromHook: true,
			},
			messageEntry("bash1", "compact", {
				role: "bashExecution",
				command: "git status",
				output: "clean",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 5,
			}),
			messageEntry("a2", "bash1", {
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-4-7",
				content: [{ type: "text", text: "switched to claude after compaction" }],
				usage: {
					input: 10,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 12,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 6,
			}),
		];

		const rewritten = rewriteOpenAiPayloadWithRemoteCompaction(
			{
				model: "gpt-5.4",
				input: [
					{ role: "developer", content: "current system prompt" },
					{
						role: "user",
						content: [
							{
								type: "input_text",
								text: `${COMPACTION_SUMMARY_PREFIX}${remoteResult.summary}${COMPACTION_SUMMARY_SUFFIX}`,
							},
						],
					},
					{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
					{ role: "user", content: [{ type: "input_text", text: "Ran `git status`\n```\nclean\n```" }] },
					{
						type: "message",
						role: "assistant",
						status: "completed",
						id: "msg_post_compaction",
						content: [{ type: "output_text", text: "switched to claude after compaction", annotations: [] }],
					},
				],
				stream: true,
			},
			{ model: OPENAI_MODEL, branchEntries: branchWithMixedTail },
		);

		// Raw provider items carry no context-boundary provenance and must never
		// authorize replacement, even when they look like session history.
		expect(rewritten).toBeUndefined();
	});

	it("stores remote compaction replacement input in result details for replay", () => {
		const result = buildOpenAiRemoteCompactionResult({
			model: OPENAI_MODEL,
			firstKeptEntryId: "u2",
			tokensBefore: 1234,
			requestInputItemCount: 5,
			response: {
				id: "resp_compact",
				created_at: 1_775_000_001,
				object: "response.compaction",
				output: [
					{
						type: "message",
						id: "u1_remote",
						role: "user",
						content: [{ type: "input_text", text: "Please inspect the build." }],
					},
					{ type: "compaction", id: "cmp_1", encrypted_content: "encrypted-summary" },
				],
				usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 },
			},
		});

		expect(result.summary).toContain("OpenAI remote compaction");
		expect(result.details.schema).toBe(OPENAI_REMOTE_COMPACTION_SCHEMA);
		expect(result.details.replacementInput).toEqual([
			{
				type: "message",
				id: "u1_remote",
				role: "user",
				content: [{ type: "input_text", text: "Please inspect the build." }],
			},
			{ type: "compaction", id: "cmp_1", encrypted_content: "encrypted-summary" },
		]);
	});

	it("stores Responses WebSocket context_compaction output in result details for replay", () => {
		const response = {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			responseId: "resp_ws_compact",
			content: [
				{
					type: "providerNative",
					subtype: "context_compaction",
					raw: { type: "context_compaction", encrypted_content: "encrypted-websocket-summary" },
				},
			],
			usage: {
				input: 1000,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1050,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1_775_000_001_000,
		} satisfies AssistantMessage;

		const result = buildOpenAiResponsesStreamCompactionResult({
			model: OPENAI_MODEL,
			firstKeptEntryId: "u2",
			tokensBefore: 1234,
			requestInput:
				createOpenAiRemoteCompactionRequest({
					model: OPENAI_MODEL,
					systemPrompt: "You are senpi.",
					branchEntries: openAiBranch(),
					tokensBefore: 1234,
				})?.body.input ?? [],
			response,
			now: () => 1_775_000_001_000,
		});

		expect(result.summary).toContain("Responses WebSocket");
		expect(result.details.transport).toBe("websocket");
		expect(result.details.requestInputItemCount).toBe(5);
		expect(result.details.replacementInput).toEqual([
			{ role: "user", content: [{ type: "input_text", text: "Please inspect the build." }] },
			{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
			{ type: "context_compaction", encrypted_content: "encrypted-websocket-summary" },
		]);
	});

	it("replays the in-flight prompt from the final provider payload", () => {
		const remoteResult = buildOpenAiRemoteCompactionResult({
			model: OPENAI_MODEL,
			firstKeptEntryId: "u2",
			tokensBefore: 1234,
			requestInputItemCount: 5,
			response: {
				id: "resp_compact",
				created_at: 1_775_000_001,
				object: "response.compaction",
				output: [
					{
						type: "message",
						id: "u1_remote",
						role: "user",
						content: [{ type: "input_text", text: "Please inspect the build." }],
					},
					{ type: "compaction", id: "cmp_1", encrypted_content: "encrypted-summary" },
				],
			},
		});
		const branchEndingAtCompaction: SessionEntry[] = [
			...openAiBranch(),
			{
				type: "compaction",
				id: "compact",
				parentId: "u2",
				timestamp: new Date(1_775_000_002_000).toISOString(),
				summary: remoteResult.summary,
				firstKeptEntryId: remoteResult.firstKeptEntryId,
				tokensBefore: remoteResult.tokensBefore,
				details: remoteResult.details,
				fromHook: true,
			},
		];

		const rewritten = rewriteOpenAiPayloadWithRemoteCompaction(
			{
				model: "gpt-5.4",
				input: [
					{ role: "developer", content: "current system prompt" },
					{
						role: "user",
						content: [
							{
								type: "input_text",
								text: `${COMPACTION_SUMMARY_PREFIX}${remoteResult.summary}${COMPACTION_SUMMARY_SUFFIX}`,
							},
						],
					},
					{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
					{ role: "user", content: [{ type: "input_text", text: "Turn three: after compaction." }] },
				],
				stream: true,
			},
			{ model: OPENAI_MODEL, branchEntries: branchEndingAtCompaction },
		);

		expect(rewritten).toBeUndefined();
	});

	it("rewrites provider payloads to replay native compacted history plus post-compact messages", () => {
		const remoteResult = buildOpenAiRemoteCompactionResult({
			model: OPENAI_MODEL,
			firstKeptEntryId: "u2",
			tokensBefore: 1234,
			requestInputItemCount: 5,
			response: {
				id: "resp_compact",
				created_at: 1_775_000_001,
				object: "response.compaction",
				output: [
					{
						type: "message",
						id: "u1_remote",
						role: "user",
						content: [{ type: "input_text", text: "Please inspect the build." }],
					},
					{ type: "compaction", id: "cmp_1", encrypted_content: "encrypted-summary" },
				],
			},
		});
		const branchWithRemoteCompaction: SessionEntry[] = [
			...openAiBranch(),
			{
				type: "compaction",
				id: "compact",
				parentId: "u2",
				timestamp: new Date(1_775_000_002_000).toISOString(),
				summary: remoteResult.summary,
				firstKeptEntryId: remoteResult.firstKeptEntryId,
				tokensBefore: remoteResult.tokensBefore,
				details: remoteResult.details,
				fromHook: true,
			},
			messageEntry("u3", "compact", {
				role: "user",
				content: [{ type: "text", text: "Continue after compaction." }],
				timestamp: 5,
			}),
		];

		const rewritten = rewriteOpenAiPayloadWithRemoteCompaction(
			{
				model: "gpt-5.4",
				input: [
					{ role: "developer", content: "current system prompt" },
					{
						role: "user",
						content: [
							{
								type: "input_text",
								text: `${COMPACTION_SUMMARY_PREFIX}${remoteResult.summary}${COMPACTION_SUMMARY_SUFFIX}`,
							},
						],
					},
					{ role: "user", content: [{ type: "input_text", text: "Great. Commit it." }] },
					{ role: "user", content: [{ type: "input_text", text: "Continue after compaction." }] },
					{ role: "user", content: [{ type: "input_text", text: "Continue after compaction." }] },
				],
				stream: true,
			},
			{ model: OPENAI_MODEL, branchEntries: branchWithRemoteCompaction },
		);

		expect(rewritten).toBeUndefined();
	});
});
