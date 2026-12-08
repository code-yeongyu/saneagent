/**
 * Every first-party adapter that maps tool results, with a reader that flattens its request body
 * into ordered user-side items (tool results and user text blocks). The body is captured through
 * `onPayload` before any network I/O, so the real serializer runs and nothing leaves the process.
 */

import { type Context, type Model, streamSimple } from "@earendil-works/pi-ai/compat";
import { expect } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";

export type WireItem =
	| { kind: "toolResult"; text: string; message: number }
	| { kind: "userText"; text: string; message: number }
	| { kind: "other"; message: number };

type Json = Record<string, unknown>;
const asRecords = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
const other = (message: number): WireItem => ({ kind: "other", message });

/** Anthropic Messages: tool_result and text blocks share one user message. */
function anthropicItems(payload: Json): WireItem[] {
	return asRecords(payload.messages).flatMap((message, index): WireItem[] => {
		if (message.role !== "user") return [other(index)];
		if (typeof message.content === "string") return [{ kind: "userText", text: message.content, message: index }];
		return asRecords(message.content).map((block): WireItem => {
			if (block.type === "tool_result") return { kind: "toolResult", text: textOf(block.content), message: index };
			if (block.type === "text") return { kind: "userText", text: String(block.text), message: index };
			return other(index);
		});
	});
}

/** Bedrock Converse: toolResult and text members of one user content list (cache points skipped). */
function bedrockItems(payload: Json): WireItem[] {
	return asRecords(payload.messages).flatMap((message, index): WireItem[] => {
		if (message.role !== "user") return [other(index)];
		return asRecords(message.content).flatMap((block): WireItem[] => {
			if (block.toolResult) return [{ kind: "toolResult", text: textOf(block.toolResult), message: index }];
			if (typeof block.text === "string") return [{ kind: "userText", text: block.text, message: index }];
			return [];
		});
	});
}

/** Gemini: functionResponse and text parts of one user content. */
function googleItems(payload: Json): WireItem[] {
	return asRecords(payload.contents).flatMap((content, index): WireItem[] => {
		if (content.role !== "user") return [other(index)];
		return asRecords(content.parts).map((part): WireItem => {
			if (part.functionResponse) return { kind: "toolResult", text: textOf(part.functionResponse), message: index };
			if (typeof part.text === "string") return { kind: "userText", text: part.text, message: index };
			return other(index);
		});
	});
}

/** Chat Completions and Mistral: each result is its own `tool` role message. */
function chatItems(payload: Json): WireItem[] {
	return asRecords(payload.messages).flatMap((message, index): WireItem[] => {
		if (message.role === "tool") return [{ kind: "toolResult", text: textOf(message.content), message: index }];
		if (message.role !== "user") return [other(index)];
		if (typeof message.content === "string") return [{ kind: "userText", text: message.content, message: index }];
		return asRecords(message.content).map(
			(part): WireItem =>
				part.type === "text" ? { kind: "userText", text: String(part.text), message: index } : other(index),
		);
	});
}

/** Responses: function_call_output items, then user message items with input_text parts. */
function responsesItems(payload: Json): WireItem[] {
	return asRecords(payload.input).flatMap((item, index): WireItem[] => {
		if (item.type === "function_call_output")
			return [{ kind: "toolResult", text: textOf(item.output), message: index }];
		if (item.role !== "user") return [other(index)];
		if (typeof item.content === "string") return [{ kind: "userText", text: item.content, message: index }];
		return asRecords(item.content).map(
			(part): WireItem =>
				part.type === "input_text" ? { kind: "userText", text: String(part.text), message: index } : other(index),
		);
	});
}

function withBaseUrl<M extends { baseUrl: string }>(model: M, baseUrl: string): M {
	return { ...model, baseUrl };
}

// Gemini 3+ replays a tool call without its thought signature as text, so these unsigned fixtures would put no
// functionResponse on the wire. The Google targets keep a Gemini 2 id over a catalog-picked row, since the
// catalog refresh retires Gemini 2 rows (senpi#2584).
function asGemini2<M extends { id: string }>(model: M): M {
	return { ...model, id: "gemini-2.5-flash" };
}

export interface WireTarget {
	name: string;
	model: () => Model<string>;
	items: (payload: Json) => WireItem[];
	/** The wire format lets user text share the message that carries the tool results. */
	sameMessage: boolean;
}

export const WIRE_TARGETS: WireTarget[] = [
	{
		name: "anthropic-messages",
		model: () => catalogModel("anthropic", "anthropic-messages"),
		items: anthropicItems,
		sameMessage: true,
	},
	{
		name: "bedrock-converse-stream",
		model: () => catalogModel("amazon-bedrock", "bedrock-converse-stream"),
		items: bedrockItems,
		sameMessage: true,
	},
	{
		name: "google-generative-ai",
		model: () => asGemini2(catalogModel("google", "google-generative-ai")),
		items: googleItems,
		sameMessage: true,
	},
	{
		name: "google-vertex",
		model: () => asGemini2(catalogModel("google-vertex", "google-vertex")),
		items: googleItems,
		sameMessage: true,
	},
	{
		name: "openai-completions",
		model: () => catalogModel("deepseek", "openai-completions"),
		items: chatItems,
		sameMessage: false,
	},
	{
		name: "mistral-conversations",
		model: () => catalogModel("mistral", "mistral-conversations"),
		items: chatItems,
		sameMessage: false,
	},
	{
		name: "openai-responses",
		model: () => catalogModel("openai", "openai-responses"),
		items: responsesItems,
		sameMessage: false,
	},
	{
		name: "openai-codex-responses",
		model: () => catalogModel("chatgpt-subscription", "openai-codex-responses"),
		items: responsesItems,
		sameMessage: false,
	},
	{
		name: "azure-openai-responses",
		model: () =>
			withBaseUrl(catalogModel("azure-openai-responses", "azure-openai-responses"), "https://example.openai.azure.com/openai/v1"),
		items: responsesItems,
		sameMessage: false,
	},
];

export async function wireItemsFor(target: WireTarget, context: Context): Promise<{ items: WireItem[]; body: string }> {
	const model = target.model();
	expect(model.api).toBe(target.name);
	let captured: Json | undefined;
	const result = await streamSimple(model, context, {
		apiKey: "test-key",
		onPayload: (payload) => {
			captured = payload as Json;
			throw new Error("payload captured");
		},
	}).result();
	expect(result.errorMessage).toBe("payload captured");
	if (!captured) throw new Error(`${target.name} built no payload`);
	return { items: target.items(captured), body: JSON.stringify(captured) };
}
