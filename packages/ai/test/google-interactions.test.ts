import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { streamSimple } from "../src/api/google-interactions.ts";
import { googlePerUserQuotaProvider } from "../src/providers/google-per-user-quota.ts";
import type { SecretStore } from "../src/auth/secret-store.ts";
import type { AssistantMessage, Context, Model, Tool } from "../src/types.ts";
import { isQuotaExhaustionMessage, isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// senpi#8485: the Google per-user quota (Google AI Ultra plan) Interactions endpoint, served by a local mock.
const noSecrets: SecretStore = { get: async () => undefined, set: async () => {}, delete: async () => {} };
const AUTH = { Authorization: "Bearer test-access-token" };

interface Recorded {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

let server: Server | undefined;

afterEach(async () => {
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
	server = undefined;
});

/** Answers every request with `events` as SSE, or with `error` as a JSON error response. */
async function startApi(reply: {
	events?: unknown[];
	error?: { status: number; body: unknown; headers?: Record<string, string> };
}): Promise<{ baseUrl: string; requests: Recorded[] }> {
	const requests: Recorded[] = [];
	server = createServer((request, response) => {
		let raw = "";
		request.on("data", (chunk) => {
			raw += chunk;
		});
		request.on("end", () => {
			requests.push({
				method: request.method ?? "",
				url: request.url ?? "",
				headers: request.headers,
				body: JSON.parse(raw),
			});
			if (reply.error) {
				response.writeHead(reply.error.status, { "content-type": "application/json", ...reply.error.headers });
				response.end(JSON.stringify(reply.error.body));
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of reply.events ?? []) response.write("data: " + JSON.stringify(event) + "\n\n");
			response.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	return { baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1beta", requests };
}

function planModel(baseUrl: string): Model<"google-interactions"> {
	const provider = googlePerUserQuotaProvider({
		client: { clientId: "fake-client-id.example.invalid", clientSecret: "fake-client-secret" },
		secretStore: noSecrets,
		userAgent: "omo/9.9.9",
	});
	const model = provider.getModels().find((entry) => entry.reasoning) as Model<"google-interactions">;
	return { ...model, baseUrl };
}

const readTool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as unknown as Tool;

const context: Context = {
	systemPrompt: "Be brief.",
	tools: [readTool],
	messages: [{ role: "user", content: "Read a.txt", timestamp: 1 }],
};

async function run(
	baseUrl: string,
	options: { reasoning?: "high"; headers?: Record<string, string> } = {},
): Promise<AssistantMessage> {
	return streamSimple(planModel(baseUrl), normalizeContext(context), {
		headers: options.headers ?? AUTH,
		maxRetries: 0,
		...(options.reasoning && { reasoning: options.reasoning }),
	}).result();
}

describe("Google per-user quota Interactions API (senpi#8485)", () => {
	it("posts a stateless request with the Bearer token and the host app's User-Agent", async () => {
		const { baseUrl, requests } = await startApi({
			events: [{ event_type: "interaction.completed", interaction: { id: "i-1", status: "completed" } }],
		});
		await run(baseUrl, { reasoning: "high" });
		const [request] = requests;
		expect(request.method).toBe("POST");
		expect(request.url).toBe("/v1beta/interactions:createPerUserQuota");
		expect(request.headers.authorization).toBe("Bearer test-access-token");
		expect(request.headers["user-agent"]).toBe("omo/9.9.9");
		expect(request.headers.accept).toBe("text/event-stream");
		expect(request.body).toMatchObject({
			model: planModel(baseUrl).id,
			store: false,
			stream: true,
			system_instruction: "Be brief.",
			generation_config: { thinking_level: "high" },
			input: [{ type: "user_input", content: [{ type: "text", text: "Read a.txt" }] }],
		});
		expect(request.body.tools).toEqual([
			expect.objectContaining({ type: "function", name: "read", description: "Read a file" }),
		]);
	});

	it("turns step events into thinking, text and a tool call", async () => {
		const { baseUrl } = await startApi({
			events: [
				{ event_type: "step.start", index: 0, step: { type: "thought" } },
				{
					event_type: "step.delta",
					index: 0,
					delta: { type: "thought_summary", content: { type: "text", text: "plan" } },
				},
				{ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig-1" } },
				{ event_type: "step.stop", index: 0 },
				{ event_type: "step.start", index: 1, step: { type: "model_output" } },
				{ event_type: "step.delta", index: 1, delta: { type: "text", text: "Read" } },
				{ event_type: "step.delta", index: 1, delta: { type: "text", text: "ing." } },
				{ event_type: "step.stop", index: 1 },
				{ event_type: "step.start", index: 2, step: { type: "function_call", id: "call-1", name: "read" } },
				{ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"path":' } },
				{ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '"a.txt"}' } },
				{ event_type: "step.stop", index: 2 },
				{
					event_type: "interaction.completed",
					interaction: {
						id: "i-2",
						status: "requires_action",
						usage: {
							total_input_tokens: 100,
							total_cached_tokens: 40,
							total_output_tokens: 10,
							total_thought_tokens: 5,
							total_tokens: 115,
						},
					},
				},
			],
		});
		const message = await run(baseUrl);
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig-1" },
			{ type: "text", text: "Reading." },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } },
		]);
		expect(message.usage).toMatchObject({ input: 60, cacheRead: 40, output: 15, totalTokens: 115 });
	});

	it("fails a stream that closes before interaction.completed", async () => {
		const { baseUrl } = await startApi({
			events: [{ event_type: "step.start", index: 0, step: { type: "model_output" } }],
		});
		const message = await run(baseUrl);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/before interaction\.completed/);
	});

	it("refuses to send a request without credentials", async () => {
		const { baseUrl, requests } = await startApi({ events: [] });
		const message = await run(baseUrl, { headers: {} });
		expect(message.errorMessage).toMatch(/No credentials/);
		expect(requests).toHaveLength(0);
	});

	const allowanceBody = {
		error: {
			code: 429,
			message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
			status: "RESOURCE_EXHAUSTED",
		},
	};

	it.each([
		{
			name: "401 asks for a new sign-in",
			status: 401,
			body: [
				{
					error: {
						code: 401,
						message: "Request had invalid authentication credentials.",
						status: "UNAUTHENTICATED",
					},
				},
			],
			message: /Run \/login to sign in again/,
			retryable: false,
		},
		{
			name: "403 says the account is not eligible",
			status: 403,
			body: { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } },
			message: /not eligible.*personal Google AI Ultra plan.*API key/i,
			retryable: false,
		},
		{
			name: "429 says the monthly shared allowance is used up and is final",
			status: 429,
			headers: { "retry-after": "864000" },
			body: allowanceBody,
			message: /monthly.*allowance.*Resets in 10d 0h/i,
			retryable: false,
		},
		{
			name: "429 per-minute limit stays retryable",
			status: 429,
			body: {
				error: {
					code: 429,
					message: "Resource has been exhausted. Please retry in 5s.",
					status: "RESOURCE_EXHAUSTED",
				},
			},
			message: /^429 /,
			retryable: true,
		},
		{
			name: "429 per-minute quota metric stays retryable and is not account exhaustion",
			status: 429,
			body: {
				error: {
					code: 429,
					message: "Quota exceeded for quota metric GenerateRequestsPerMinute. Please retry in 5s.",
					status: "RESOURCE_EXHAUSTED",
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.QuotaFailure",
							violations: [{ quotaId: "GenerateRequestsPerMinute", quotaValue: "60" }],
						},
					],
				},
			},
			message:
				/Quota exceeded for quota metric GenerateRequestsPerMinute.*Per-minute limit on the Google AI Ultra plan/,
			retryable: true,
		},
		{
			name: "400 search grounding is unsupported",
			status: 400,
			body: {
				error: {
					code: 400,
					message: "Search grounding is not supported for per-user quota requests.",
					status: "INVALID_ARGUMENT",
				},
			},
			message: /Search grounding is not supported on the Google AI Ultra plan/,
			retryable: false,
		},
		{
			name: "403 file search is unsupported",
			status: 403,
			body: {
				error: {
					code: 403,
					message: "File search is not available for this request.",
					status: "PERMISSION_DENIED",
				},
			},
			message: /File search is not supported on the Google AI Ultra plan/,
			retryable: false,
		},
		{
			name: "zero-quota 429 for image generation is unsupported",
			status: 429,
			body: {
				error: {
					code: 429,
					message: "Quota exceeded for image generation. Please upgrade your tier.",
					status: "RESOURCE_EXHAUSTED",
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.QuotaFailure",
							violations: [{ quotaId: "GenerateImagesPerDay", quotaValue: "0" }],
						},
					],
				},
			},
			message: /Image generation is not supported on the Google AI Ultra plan/,
			retryable: false,
		},
		{
			name: "400 text-to-speech is unsupported",
			status: 400,
			body: {
				error: {
					code: 400,
					message: "Text-to-speech output is not supported for per-user quota.",
					status: "INVALID_ARGUMENT",
				},
			},
			message: /Text-to-speech is not supported on the Google AI Ultra plan/,
			retryable: false,
		},
		{
			name: "400 for a model outside the plan names the model",
			status: 400,
			body: {
				error: {
					code: 400,
					message: "This model is not supported for per-user quota.",
					status: "INVALID_ARGUMENT",
				},
			},
			message: /is not available on the Google AI Ultra plan/,
			retryable: false,
		},
	])("$name", async ({ status, body, headers, message, retryable }) => {
		const { baseUrl, requests } = await startApi({ error: { status, body, headers } });
		const result = await run(baseUrl);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(message);
		expect(isRetryableAssistantError(result)).toBe(retryable);
		expect(requests).toHaveLength(1);
	});

	it("keeps a per-minute quota metric out of quota exhaustion", async () => {
		const { baseUrl } = await startApi({
			error: {
				status: 429,
				body: {
					error: {
						code: 429,
						message: "Quota exceeded for quota metric GenerateRequestsPerMinute. Please retry in 5s.",
					},
				},
			},
		});
		expect(isQuotaExhaustionMessage((await run(baseUrl)).errorMessage)).toBe(false);
	});

	it.each([
		{
			name: "monthly allowance",
			error: {
				code: 429,
				status: "RESOURCE_EXHAUSTED",
				message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
			},
			message: /Monthly Google AI Ultra plan allowance reached/,
			retryable: false,
			exhausted: true,
		},
		{
			name: "per-minute limit",
			error: {
				code: 429,
				status: "RESOURCE_EXHAUSTED",
				message: "Quota exceeded for quota metric GenerateRequestsPerMinute. Please retry in 5s.",
			},
			message: /Per-minute limit on the Google AI Ultra plan/,
			retryable: true,
			exhausted: false,
		},
		{
			name: "expired sign-in",
			error: { code: 401, status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials." },
			message: /Run \/login to sign in again/,
			retryable: false,
			exhausted: false,
		},
	])("classifies a streamed $name error event like the HTTP one", async ({ error, message, retryable, exhausted }) => {
		const { baseUrl } = await startApi({
			events: [
				{ event_type: "step.start", index: 0, step: { type: "model_output" } },
				{ event_type: "error", error },
			],
		});
		const result = await run(baseUrl);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(message);
		expect(isRetryableAssistantError(result)).toBe(retryable);
		expect(isQuotaExhaustionMessage(result.errorMessage)).toBe(exhausted);
	});

	it("classifies the monthly allowance as quota exhaustion", async () => {
		const { baseUrl } = await startApi({ error: { status: 429, body: allowanceBody } });
		expect(isQuotaExhaustionMessage((await run(baseUrl)).errorMessage)).toBe(true);
	});
});
