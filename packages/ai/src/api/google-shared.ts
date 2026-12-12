/**
 * Shared utilities for Google Generative AI and Google Vertex providers.
 */

import {
	type Content,
	FinishReason,
	FunctionCallingConfigMode,
	ThinkingLevel as GoogleSdkThinkingLevel,
	type Part,
	type ThinkingConfig,
} from "@google/genai";
import { isGoogleGeneration4OrLaterModelId } from "../google-thinking-generation.ts";
import { clampThinkingLevel } from "../models.ts";
import type {
	ImageContent,
	Model,
	ProviderNativeContent,
	StopReason,
	StreamOptions,
	TextContent,
	ThinkingLevel,
	Tool,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { normalizeToolCallId } from "../utils/tool-call-id.ts";
import { collapseSystemMessages, withoutInitialSystemMessage } from "../utils/transcript.ts";
import { getJsonSchemaToolParameters, resolveJsonSchemaStrictSampling } from "./constrained-sampling.ts";
import { transformMessages } from "./transform-messages.ts";

type GoogleApiType = "google-generative-ai" | "google-vertex";

/**
 * Thinking level for Gemini 3 models.
 * Mirrors Google's ThinkingLevel enum values.
 */
export type GoogleApiThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
export type ResolvedGoogleThinkingLevel = Exclude<ThinkingLevel, "xhigh" | "max">;

const GOOGLE_SDK_THINKING_LEVEL_MAP: Record<GoogleApiThinkingLevel, GoogleSdkThinkingLevel> = {
	THINKING_LEVEL_UNSPECIFIED: GoogleSdkThinkingLevel.THINKING_LEVEL_UNSPECIFIED,
	MINIMAL: GoogleSdkThinkingLevel.MINIMAL,
	LOW: GoogleSdkThinkingLevel.LOW,
	MEDIUM: GoogleSdkThinkingLevel.MEDIUM,
	HIGH: GoogleSdkThinkingLevel.HIGH,
};

/** Resolve a supported pi level or model-specific Google mapping to a standard Google level. */
export function resolveGoogleThinkingLevel<T extends GoogleApiType>(
	model: Model<T>,
	level: ThinkingLevel,
): ResolvedGoogleThinkingLevel {
	const mapped = model.thinkingLevelMap?.[level];
	const resolvedLevel = typeof mapped === "string" ? mapped.toLowerCase() : level;
	switch (resolvedLevel) {
		case "minimal":
		case "low":
		case "medium":
		case "high":
			return resolvedLevel;
		default:
			throw new Error(
				`Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${String(mapped)}`,
			);
	}
}

/**
 * Whether this model uses Gemini's discrete `thinkingLevel` control instead of
 * the token-based `thinkingBudget` control. Supported levels come from the
 * model's `thinkingLevelMap`; this only selects the Google wire format.
 */
export function usesGoogleThinkingLevel<T extends GoogleApiType>(model: Model<T>): boolean {
	const id = model.id.toLowerCase();
	return (
		// Match Gemini 3 Pro/Flash IDs with or without a minor version, such as
		// gemini-3-flash-preview, gemini-3.1-pro-preview, and gemini-3.8-flash.
		/gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
		// Generation 4 and later only accept discrete levels; a budget is rejected with HTTP 400 (senpi#3292).
		isGoogleGeneration4OrLaterModelId(id) ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest" ||
		// Match both hosted Gemma 4 naming forms: gemma-4-* and gemma4-*.
		/gemma-?4/.test(id)
	);
}

export function toGoogleThinkingLevel(level: ResolvedGoogleThinkingLevel): GoogleApiThinkingLevel {
	switch (level) {
		case "minimal":
			return "MINIMAL";
		case "low":
			return "LOW";
		case "medium":
			return "MEDIUM";
		case "high":
			return "HIGH";
	}
}

export function toGoogleSdkThinkingLevel(level: GoogleApiThinkingLevel): GoogleSdkThinkingLevel {
	return GOOGLE_SDK_THINKING_LEVEL_MAP[level];
}

export function getDisabledGoogleThinkingConfig<T extends GoogleApiType>(model: Model<T>): ThinkingConfig {
	if (!usesGoogleThinkingLevel(model)) return { thinkingBudget: 0 };

	const fallback = clampThinkingLevel(model, "off");
	if (fallback === "off") return { thinkingBudget: 0 };

	const resolvedLevel = resolveGoogleThinkingLevel(model, fallback);
	const apiLevel = toGoogleThinkingLevel(resolvedLevel);
	return { thinkingLevel: toGoogleSdkThinkingLevel(apiLevel) };
}

/**
 * Determines whether a streamed Gemini `Part` should be treated as "thinking".
 *
 * Protocol note (Gemini / Vertex AI thought signatures):
 * - `thought: true` is the definitive marker for thinking content (thought summaries).
 * - `thoughtSignature` is an encrypted representation of the model's internal thought process
 *   used to preserve reasoning context across multi-turn interactions.
 * - `thoughtSignature` can appear on ANY part type (text, functionCall, etc.) - it does NOT
 *   indicate the part itself is thinking content.
 * - For non-functionCall responses, the signature appears on the last part for context replay.
 * - When persisting/replaying model outputs, signature-bearing parts must be preserved as-is;
 *   do not merge/move signatures across parts.
 *
 * See: https://ai.google.dev/gemini-api/docs/thought-signatures
 */
export function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}

/**
 * Retain thought signatures during streaming.
 *
 * Some backends only send `thoughtSignature` on the first delta for a given part/block; later deltas may omit it.
 * This helper preserves the last non-empty signature for the current block.
 *
 * Note: this does NOT merge or move signatures across distinct response parts. It only prevents
 * a signature from being overwritten with `undefined` within the same streamed block.
 */
export function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	if (typeof incoming === "string" && incoming.length > 0) return incoming;
	return existing;
}

// Thought signatures must be base64 for Google APIs (TYPE_BYTES).
const base64SignaturePattern = /^[A-Za-z0-9+/]+={0,2}$/;

function isValidThoughtSignature(signature: string | undefined): boolean {
	if (!signature) return false;
	if (signature.length % 4 !== 0) return false;
	return base64SignaturePattern.test(signature);
}

/**
 * Only keep signatures from the same provider/model and with valid base64.
 */
function resolveThoughtSignature(isSameProviderAndModel: boolean, signature: string | undefined): string | undefined {
	return isSameProviderAndModel && isValidThoughtSignature(signature) ? signature : undefined;
}

/**
 * Models via Google APIs that require explicit tool call IDs in function calls/responses.
 */
export function requiresToolCallId(modelId: string): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(modelId);
	return (
		modelId.startsWith("claude-") ||
		modelId.startsWith("gpt-oss-") ||
		(geminiMajorVersion !== undefined && geminiMajorVersion >= 3)
	);
}

/**
 * Gemini 3+ strictly validates replayed tool calls: the first functionCall part of every replayed
 * step must carry the thoughtSignature the model returned, or the API answers
 * 400 "Function call is missing a thought_signature in functionCall parts" (Vertex and AI
 * Studio both; enforced even at MINIMAL thinking). See:
 * https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures
 */
function requiresThoughtSignatureReplay(modelId: string): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(modelId);
	return geminiMajorVersion !== undefined && geminiMajorVersion >= 3;
}

/**
 * Vertex's Gemini 3+ parser rejects a user turn whose functionResponse parts are followed by any
 * other part in the same turn, misreporting the request as "Requests ending with a model turn are
 * not supported" even though it ends on a user turn (senpi#3633). Gemini 2 and earlier accept
 * either order, so merged user turns are reordered only for the generations that reject this shape.
 */
function requiresFunctionResponseTrailingOrder(modelId: string): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(modelId);
	return geminiMajorVersion !== undefined && geminiMajorVersion >= 3;
}

// `gemini` may follow a vendor prefix or path segment (`google-gemini-4-neon`, `models/gemini-3-pro`).
function getGeminiMajorVersion(modelId: string): number | undefined {
	const match = modelId.toLowerCase().match(/(?:^|[^a-z0-9])gemini(?:-live)?-(\d+)/);
	if (!match) return undefined;
	return Number.parseInt(match[1], 10);
}

function supportsMultimodalFunctionResponse(modelId: string): boolean {
	const geminiMajorVersion = getGeminiMajorVersion(modelId);
	if (geminiMajorVersion !== undefined) {
		return geminiMajorVersion >= 3;
	}
	return true;
}

// Gemini expects `contents` to alternate between user and model turns: the @google/genai Chat history contract is
// "a list of contents alternating between user and model", and generateContent answers 400 "Please ensure that
// multiturn requests alternate between user and model" for adjacent same-role turns. Adjacent senpi messages can
// share a role (the hidden environment-context user message right before the prompt, a user prompt after tool
// results, the Gemini < 3 tool-result image turn), so a turn whose role matches the previous one is folded into it
// with its parts kept in order. This also keeps every function response of one model turn in a single user turn,
// which Cloud Code Assist requires.
function appendContent(contents: Content[], content: Content): void {
	const previous = contents[contents.length - 1];
	if (previous?.role === content.role && previous.parts && content.parts) {
		previous.parts.push(...content.parts);
		return;
	}
	contents.push(content);
}

/**
 * Convert internal messages to Gemini Content[] format.
 */
export function convertMessages<T extends GoogleApiType>(
	model: Model<T>,
	context: TranscriptContext,
	options: { preserveThinking?: boolean } = {},
): Content[] {
	// Gemini has no mid-conversation system messages; the leading prompt is sent as systemInstruction.
	const conversation = withoutInitialSystemMessage(collapseSystemMessages(context).messages);
	const contents: Content[] = [];
	// Tool-call blocks replayed as text under a strict-signature model; their paired tool
	// results must follow the same shape so no unpaired functionResponse part is emitted.
	const textToolCallIds = new Set<string>();
	const normalizeId = (id: string): string => {
		if (!requiresToolCallId(model.id)) return id;
		return normalizeToolCallId(id);
	};

	const transformedMessages = transformMessages(conversation, model, normalizeId, {
		preserveThinking: options.preserveThinking,
	});

	for (let msgIndex = 0; msgIndex < transformedMessages.length; msgIndex++) {
		const msg = transformedMessages[msgIndex];
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				appendContent(contents, {
					role: "user",
					parts: [{ text: sanitizeSurrogates(msg.content) }],
				});
			} else {
				const parts: Part[] = msg.content.map((item) => {
					if (item.type === "text") {
						return { text: sanitizeSurrogates(item.text) };
					} else {
						return {
							inlineData: {
								mimeType: item.mimeType,
								data: item.data,
							},
						};
					}
				});
				if (parts.length === 0) continue;
				appendContent(contents, {
					role: "user",
					parts,
				});
			}
		} else if (msg.role === "assistant") {
			const parts: Part[] = [];
			// Check if message is from same provider and model - only then keep thinking blocks
			const isSameProviderAndModel = msg.provider === model.provider && msg.model === model.id;

			// Gemini 3+ strict-validates thought signatures on historical as well as current turns.
			// If the first toolCall block lacks a valid signature from this exact provider and model,
			// replay the whole step as text. The skip_thought_signature_validator sentinel is rejected
			// by Vertex (pi-mono #4032), while text replay works on both Google provider paths and
			// avoids emitting unsigned functionCall parts after a cross-model switch or session resume.
			const firstToolCall = msg.content.find((b): b is ToolCall => b.type === "toolCall");
			const hasValidFirstSignature =
				firstToolCall !== undefined &&
				resolveThoughtSignature(isSameProviderAndModel, firstToolCall.thoughtSignature) !== undefined;

			const replayUnsignedToolCallsAsText = requiresThoughtSignatureReplay(model.id) && !hasValidFirstSignature;

			for (const block of msg.content) {
				if (block.type === "text") {
					const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.textSignature);
					// Skip empty text blocks — unless they carry a thought signature. Gemini can attach
					// the signature to a part whose visible text is empty and requires it echoed back;
					// dropping it breaks the reasoning chain and the model intermittently ends mid-task
					// turns with a thought-only STOP (empty completion, no tool call).
					if ((!block.text || block.text.trim() === "") && !thoughtSignature) continue;
					parts.push({
						text: sanitizeSurrogates(block.text),
						...(thoughtSignature && { thoughtSignature }),
					});
				} else if (block.type === "thinking") {
					// Only keep as thinking block if same provider AND same model
					// Otherwise convert to plain text (no tags to avoid model mimicking them)
					if (isSameProviderAndModel) {
						const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thinkingSignature);
						// Same rule as text blocks: an empty thinking block is dropped only when it
						// carries no signature (mirrors the anthropic converter's handling).
						if ((!block.thinking || block.thinking.trim() === "") && !thoughtSignature) continue;
						parts.push({
							thought: true,
							text: sanitizeSurrogates(block.thinking),
							...(thoughtSignature && { thoughtSignature }),
						});
					} else {
						// Cross-provider/model: the signature is unusable, empty blocks stay dropped.
						if (!block.thinking || block.thinking.trim() === "") continue;
						parts.push({
							text: sanitizeSurrogates(block.thinking),
						});
					}
				} else if (block.type === "toolCall") {
					if (replayUnsignedToolCallsAsText) {
						textToolCallIds.add(block.id);
						parts.push({
							text: sanitizeSurrogates(
								`[Tool Call: ${block.name} (id: ${block.id})]\nArguments: ${JSON.stringify(block.arguments ?? {}, null, 2)}`,
							),
						});
					} else {
						const thoughtSignature = resolveThoughtSignature(isSameProviderAndModel, block.thoughtSignature);
						const part: Part = {
							functionCall: {
								name: block.name,
								args: block.arguments ?? {},
								...(requiresToolCallId(model.id) ? { id: block.id } : {}),
							},
							...(thoughtSignature && { thoughtSignature }),
						};
						parts.push(part);
					}
				} else if (block.type === "providerNative") {
					// providerNative blocks are not replayed to Google.
				}
			}

			if (parts.length === 0) continue;
			appendContent(contents, {
				role: "model",
				parts,
			});
		} else if (msg.role === "toolResult") {
			// Extract text and image content
			const textContent = msg.content.filter((c): c is TextContent => c.type === "text");
			const textResult = textContent.map((c) => c.text).join("\n");
			const allImageBlocks = msg.content.filter((c): c is ImageContent => c.type === "image");
			const modelAcceptsImages = model.input.includes("image");
			const imageContent = modelAcceptsImages ? allImageBlocks : [];

			const imageParts: Part[] = imageContent.map((imageBlock) => ({
				inlineData: {
					mimeType: imageBlock.mimeType,
					data: imageBlock.data,
				},
			}));

			const sanitizedToolName = sanitizeSurrogates(msg.toolName);

			// A tool call replayed as text pairs with its result as text: an unpaired
			// functionResponse part would break the model turn's call/response pairing.
			if (textToolCallIds.has(msg.toolCallId)) {
				// Unsupported tool images never arrive here as image blocks: transformMessages already
				// replaced them with placeholder text for non-vision models, so an image-only result on
				// such a model reaches this branch as text. A vision model's image-only result keeps an
				// empty body and pairs with the inlineData parts appended below.
				let bodyText = "";
				if (textResult.length > 0) {
					bodyText = `\n${sanitizeSurrogates(textResult)}`;
				} else if (allImageBlocks.length === 0) {
					bodyText = "\n(no output)";
				}
				const errorMarker = msg.isError ? " (error)" : "";
				const callIdPart = ` (id: ${msg.toolCallId})`;
				appendContent(contents, {
					role: "user",
					parts: [
						{ text: `[Tool Result: ${sanitizedToolName}${callIdPart}]${errorMarker}${bodyText}` },
						...imageParts,
					],
				});
				continue;
			}

			const hasText = textResult.length > 0;
			const hasImages = imageContent.length > 0;

			// Gemini 3+ models support multimodal function responses with images nested inside
			// functionResponse.parts. Claude and other non-Gemini models behind Cloud Code Assist /
			// Gemini < 3 still needs a separate user image turn.
			const modelSupportsMultimodalFunctionResponse = supportsMultimodalFunctionResponse(model.id);

			// Use "output" key for success, "error" key for errors as per SDK documentation
			const responseValue = hasText ? sanitizeSurrogates(textResult) : hasImages ? "(see attached image)" : "";

			const includeId = requiresToolCallId(model.id);
			const functionResponsePart: Part = {
				functionResponse: {
					name: sanitizedToolName,
					response: msg.isError ? { error: responseValue } : { output: responseValue },
					...(hasImages && modelSupportsMultimodalFunctionResponse && { parts: imageParts }),
					...(includeId ? { id: msg.toolCallId } : {}),
				},
			};

			appendContent(contents, {
				role: "user",
				parts: [functionResponsePart],
			});

			// For Gemini < 3, images follow the function response as plain parts of the same user turn
			if (hasImages && !modelSupportsMultimodalFunctionResponse) {
				appendContent(contents, {
					role: "user",
					parts: [{ text: "Tool result image:" }, ...imageParts],
				});
			}
		}
	}

	// Gemini 3+ requires functionResponse parts to be last in a user turn. Reordering a merged
	// turn can cost a prefix-cache hit, but sending trailing text or inlineData returns a 400.
	if (requiresFunctionResponseTrailingOrder(model.id)) {
		for (const content of contents) {
			if (content.role !== "user" || !content.parts) continue;
			const functionResponses = content.parts.filter((part) => part.functionResponse !== undefined);
			if (functionResponses.length === 0) continue;
			content.parts = [...content.parts.filter((part) => part.functionResponse === undefined), ...functionResponses];
		}
	}

	return contents;
}

function dominantPartKey(part: Part): string {
	const entries = Object.entries(part) as Array<[string, unknown]>;
	const dominantEntry = entries.find(([, value]) => value !== undefined && value !== null);
	return dominantEntry?.[0] ?? "unknown";
}

export function toProviderNativeContent(part: Part): ProviderNativeContent {
	if (part.executableCode !== undefined) {
		return {
			type: "providerNative",
			subtype: "executableCode",
			raw: { executableCode: part.executableCode },
		};
	}

	if (part.codeExecutionResult !== undefined) {
		return {
			type: "providerNative",
			subtype: "codeExecutionResult",
			raw: { codeExecutionResult: part.codeExecutionResult },
		};
	}

	return {
		type: "providerNative",
		subtype: dominantPartKey(part),
		raw: part,
	};
}

const JSON_SCHEMA_META_DECLARATIONS = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$dynamicAnchor",
	"$vocabulary",
	"$comment",
	"$defs",
	"definitions", // pre-draft-2019-09 equivalent of $defs
]);

/**
 * Strip meta-declarations from a schema obj
 */
function sanitizeForOpenApi(schema: unknown): unknown {
	if (typeof schema !== "object" || schema === null) {
		return schema;
	}

	if (Array.isArray(schema)) {
		return schema.map(sanitizeForOpenApi);
	}

	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (JSON_SCHEMA_META_DECLARATIONS.has(key)) continue;
		result[key] = sanitizeForOpenApi(value);
	}
	return result;
}

/**
 * Keywords whose values hold instance data, not subschemas. These must be
 * passed through untouched so that e.g. `const: { optional: true }` is
 * preserved as legitimate data.
 */
const SCHEMA_VALUE_KEYWORDS = new Set(["const", "default", "examples", "enum"]);

/**
 * Keywords whose values are maps of name → subschema (e.g. `properties`).
 * The map keys are instance property / definition names and must be
 * preserved even if one happens to be named `optional`.
 */
const SCHEMA_MAP_KEYS_STRIP = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/**
 * Strip the non-standard 'optional' keyword from a JSON schema object.
 *
 * Position-aware: only strips `optional` when it appears as a schema keyword
 * (a sibling of `type`, `properties`, etc.). Preserves `optional` when it is
 * a property name inside `properties`/`patternProperties`/`$defs`/`definitions`,
 * and does not traverse value keywords (`const`/`default`/`examples`/`enum`)
 * whose contents are instance data, not subschemas.
 */
function stripOptional(schema: unknown): unknown {
	if (typeof schema !== "object" || schema === null) {
		return schema;
	}

	if (Array.isArray(schema)) {
		return schema.map(stripOptional);
	}

	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		// Strip the non-standard 'optional' keyword from schema keyword position.
		if (key === "optional") continue;

		// Value keywords hold instance data, not schemas — pass through untouched.
		if (SCHEMA_VALUE_KEYWORDS.has(key)) {
			result[key] = value;
			continue;
		}

		// Map keys hold instance property names / definition names as keys.
		// Preserve each key but recurse into the subschema value.
		if (SCHEMA_MAP_KEYS_STRIP.has(key) && typeof value === "object" && value !== null && !Array.isArray(value)) {
			const map: Record<string, unknown> = {};
			for (const [name, subschema] of Object.entries(value as Record<string, unknown>)) {
				map[name] = stripOptional(subschema);
			}
			result[key] = map;
			continue;
		}

		// All other keywords hold schemas (or schema arrays) — recurse.
		result[key] = stripOptional(value);
	}
	return result;
}

/**
 * Convert tools to Gemini function declarations format.
 *
 * By default uses `parametersJsonSchema` which supports full JSON Schema (including
 * anyOf, oneOf, const, etc.). Set `useParameters` to true to use the legacy `parameters`
 * field instead (OpenAPI 3.03 Schema). This is needed for Cloud Code Assist with Claude
 * models, where the API translates `parameters` into Anthropic's `input_schema`.
 */
export function convertTools(
	tools: Tool[],
	useParameters = false,
	supportsStrictMode = true,
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (tools.length === 0) return undefined;
	return [
		{
			functionDeclarations: tools.map((tool) => {
				const strict = resolveJsonSchemaStrictSampling(tool, supportsStrictMode);
				const parameters = getJsonSchemaToolParameters(tool, strict);
				return {
					name: tool.name,
					description: tool.description,
					...(useParameters
						? { parameters: stripOptional(sanitizeForOpenApi(parameters)) }
						: { parametersJsonSchema: stripOptional(parameters) }),
				};
			}),
		},
	];
}

/** Gemini 3+ enforces required function parameters in validated tool-calling modes. */
export function supportsGoogleStrictToolSampling(modelId: string): boolean {
	const majorVersion = getGeminiMajorVersion(modelId);
	return majorVersion !== undefined && majorVersion >= 3;
}

/** Map tool choice string to Gemini FunctionCallingConfigMode. */
export function mapToolChoice(choice: string): FunctionCallingConfigMode {
	switch (choice) {
		case "auto":
			return FunctionCallingConfigMode.AUTO;
		case "none":
			return FunctionCallingConfigMode.NONE;
		case "any":
			return FunctionCallingConfigMode.ANY;
		default:
			return FunctionCallingConfigMode.AUTO;
	}
}

export function resolveGoogleFunctionCallingMode(
	tools: Tool[],
	toolChoice: string | undefined,
	supportsStrictMode: boolean,
): FunctionCallingConfigMode | undefined {
	const useStrictMode = tools.some((tool) => resolveJsonSchemaStrictSampling(tool, supportsStrictMode) === true);
	if (toolChoice === "none" || toolChoice === "any") {
		return mapToolChoice(toolChoice);
	}
	if (useStrictMode) {
		return FunctionCallingConfigMode.VALIDATED;
	}
	return toolChoice ? mapToolChoice(toolChoice) : undefined;
}

/**
 * Map Gemini FinishReason to our StopReason.
 */
export function mapStopReason(reason: FinishReason): StopReason {
	// The Gemini API returns MALFORMED_RESPONSE for a generation that produced nothing usable, but the SDK's
	// FinishReason enum does not list it (googleapis/python-genai#2937). Like its siblings it is an error stop.
	if ((reason as string) === "MALFORMED_RESPONSE") return "error";
	switch (reason) {
		case FinishReason.STOP:
			return "stop";
		case FinishReason.MAX_TOKENS:
			return "length";
		case FinishReason.BLOCKLIST:
		case FinishReason.PROHIBITED_CONTENT:
		case FinishReason.SPII:
		case FinishReason.SAFETY:
		case FinishReason.IMAGE_SAFETY:
		case FinishReason.IMAGE_PROHIBITED_CONTENT:
		case FinishReason.IMAGE_RECITATION:
		case FinishReason.IMAGE_OTHER:
		case FinishReason.RECITATION:
		case FinishReason.FINISH_REASON_UNSPECIFIED:
		case FinishReason.OTHER:
		case FinishReason.LANGUAGE:
		case FinishReason.MALFORMED_FUNCTION_CALL:
		case FinishReason.UNEXPECTED_TOOL_CALL:
		case FinishReason.TOO_MANY_TOOL_CALLS:
		case FinishReason.NO_IMAGE:
			return "error";
		default: {
			const _exhaustive: never = reason;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
/**
 * Map string finish reason to our StopReason (for raw API responses).
 */
export function mapStopReasonString(reason: string): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
			return "length";
		default:
			return "error";
	}
}

/**
 * Run a Google GenAI SDK request with the shared provider retry policy
 * (408/409/429/5xx with backoff, honoring retry-after), mirroring how the
 * Anthropic and OpenAI adapters wrap their initial request in
 * retryProviderRequest. The SDK's ApiError has a `status` property but no
 * `headers` property, and retryProviderRequest only retries errors that carry
 * both, so normalize the error by adding the missing `headers` before
 * rethrowing.
 */
export function retryGoogleRequest<T>(
	request: () => Promise<T>,
	options?: Pick<StreamOptions, "maxRetries" | "maxRetryDelayMs" | "signal">,
): Promise<T> {
	return retryProviderRequest(
		async () => {
			try {
				return await request();
			} catch (error) {
				if (error instanceof Error && "status" in error && !("headers" in error)) {
					(error as { headers?: Headers }).headers = undefined;
				}
				throw error;
			}
		},
		{
			maxRetries: options?.maxRetries,
			maxRetryDelayMs: options?.maxRetryDelayMs,
			signal: options?.signal,
		},
	);
}
