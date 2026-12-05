import { type ImageContent, type TextContent, registerToolArgumentValidator } from "@earendil-works/pi-ai";
import type { ValidateFunction } from "ajv";
import { type TSchema, Type } from "typebox";
import { compileModernSchema, McpToolSchemaError } from "../modern/tool-schema.ts";
import { buildMcpToolNames, type McpToolNameEntry } from "./naming.ts";
import { collectAllPages, type McpListPage, type McpPaginationResult } from "./pagination.ts";

export type { McpListPage, McpPaginationResult, McpToolNameEntry };
export { buildMcpToolNames, collectAllPages };

interface SchemaConversionResult {
	schema: TSchema;
	warnings: string[];
}

interface OutputSchemaRetryResult {
	schema: Record<string, unknown>;
	warnings: string[];
}

export type McpContentBlock =
	| { type: "text"; text?: unknown }
	| { type: "image"; data?: unknown; mimeType?: unknown }
	| { type: "audio"; data?: unknown; mimeType?: unknown }
	| { type: "resource"; resource?: unknown }
	| { type: "resource_link"; uri?: unknown; name?: unknown; description?: unknown; mimeType?: unknown }
	| Record<string, unknown>;

export type McpMappedContentBlock =
	| TextContent
	| ImageContent
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource"; resource: unknown }
	| { type: "resource_link"; uri: string; name?: string; description?: string; mimeType?: string };

export interface McpToolResultLike {
	content?: McpContentBlock[];
	structuredContent?: unknown;
	isError?: boolean;
}

export type McpMappedToolResult =
	| { ok: true; content: McpMappedContentBlock[] }
	| { ok: false; error: { message: string; content: McpMappedContentBlock[] } };

const PERMISSIVE_OBJECT_SCHEMA = { type: "object", properties: {} } as const;
/** Above this serialized size structuredContent is appended without comparing it to the text blocks. */
const MAX_STRUCTURED_COMPARE_LENGTH = 1024 * 1024;

export function convertJsonSchemaToTypeBox(
	schema: unknown,
	modern = false,
	onSchemaProblem?: (error: McpToolSchemaError) => void,
): SchemaConversionResult {
	if (modern && (typeof schema === "boolean" || isRecord(schema))) {
		let compiled: ValidateFunction | undefined;
		const validate: { (value: unknown): boolean; errors?: ValidateFunction["errors"] } = (value) => {
			// Compiled on first use (senpi#5402); a schema that cannot compile is reported once by the caller.
			try {
				compiled ??= compileModernSchema(schema);
			} catch (error) {
				if (error instanceof McpToolSchemaError) onSchemaProblem?.(error);
				throw error;
			}
			const valid = compiled(value);
			validate.errors = compiled.errors;
			return valid;
		};
		// TypeBox/tool APIs require an object container. allOf preserves the exact
		// boolean constraint; provider-specific object adaptation happens in pi-ai.
		const parameters = Type.Unsafe<unknown>(
			typeof schema === "boolean" ? { allOf: [schema] } : structuredClone(schema),
		);
		registerToolArgumentValidator(parameters, validate);
		return { schema: parameters, warnings: [] };
	}
	if (!isRecord(schema)) {
		return {
			schema: Type.Unsafe<unknown>({ ...PERMISSIVE_OBJECT_SCHEMA }),
			warnings: ["MCP schema is not an object; using permissive object schema."],
		};
	}
	const unresolved = findUnresolvedRef(schema);
	if (unresolved !== undefined) {
		throw new McpToolSchemaError(
			"MCP_SCHEMA_UNRESOLVED_REF",
			`MCP schema $ref ${JSON.stringify(unresolved)} is not a resolvable local reference.`,
		);
	}
	// Local and recursive refs are ordinary JSON Schema: they and their $defs pass through unchanged.
	const { $schema: _dialect, ...withoutDialect } = schema;
	return { schema: Type.Unsafe<unknown>(stripNullTypesInRecord(withoutDialect)), warnings: [] };
}

/** Why a legacy tool schema cannot be offered, or undefined when it can. */
export function legacyToolSchemaProblem(schema: unknown): McpToolSchemaError | undefined {
	const unresolved = isRecord(schema) ? findUnresolvedRef(schema) : undefined;
	return unresolved === undefined
		? undefined
		: new McpToolSchemaError(
				"MCP_SCHEMA_UNRESOLVED_REF",
				`MCP schema $ref ${JSON.stringify(unresolved)} is not a resolvable local reference.`,
			);
}

export function prepareOutputSchemaRetry(schema: unknown): OutputSchemaRetryResult {
	const warnings: string[] = [];
	const record: Record<string, unknown> = isRecord(schema) ? { ...schema } : { ...PERMISSIVE_OBJECT_SCHEMA };
	if (hasOwn(record, "$schema")) {
		delete record.$schema;
		warnings.push("Stripped top-level $schema from MCP outputSchema retry.");
	}
	if (hasOwn(record, "additionalProperties")) {
		delete record.additionalProperties;
		warnings.push("Stripped top-level additionalProperties from MCP outputSchema retry.");
	}
	return { schema: record, warnings };
}

export function mapMcpToolResult(result: McpToolResultLike): McpMappedToolResult {
	const content = mapMcpContent(result);
	if (result.isError === true) {
		return { ok: false, error: { message: contentToErrorMessage(content), content } };
	}
	return { ok: true, content };
}

function mapMcpContent(result: McpToolResultLike): McpMappedContentBlock[] {
	const content: McpMappedContentBlock[] = [];
	for (const block of result.content ?? []) {
		content.push(mapContentBlock(block));
	}
	if (result.structuredContent !== undefined) {
		const serialized = stringifyJson(result.structuredContent);
		// Servers SHOULD mirror structuredContent in a text block; add it only when no text block already carries it.
		if (
			serialized.length > MAX_STRUCTURED_COMPARE_LENGTH ||
			!content.some((block) => block.type === "text" && textCarriesValue(block.text, result.structuredContent))
		) {
			content.push({ type: "text", text: serialized });
		}
	}
	if (content.length === 0) {
		content.push({ type: "text", text: "(empty result)" });
	}
	return content;
}

function textCarriesValue(text: string, value: unknown): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return false;
	}
	return jsonEqual(parsed, value);
}

/** Deep JSON equality; object key order is ignored, numbers compare by value. */
function jsonEqual(left: unknown, right: unknown): boolean {
	if (Array.isArray(left) || Array.isArray(right)) {
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((entry, index) => jsonEqual(entry, right[index]))
		);
	}
	if (isRecord(left) && isRecord(right)) {
		const keys = Object.keys(left);
		return (
			keys.length === Object.keys(right).length &&
			keys.every((key) => hasOwn(right, key) && jsonEqual(left[key], right[key]))
		);
	}
	return left === right;
}

function mapContentBlock(block: McpContentBlock): McpMappedContentBlock {
	if (block.type === "text") {
		return { type: "text", text: typeof block.text === "string" ? block.text : stringifyJson(block.text) };
	}
	if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
		return { type: "image", data: block.data, mimeType: block.mimeType };
	}
	if (block.type === "audio" && typeof block.data === "string" && typeof block.mimeType === "string") {
		return { type: "audio", data: block.data, mimeType: block.mimeType };
	}
	if (block.type === "resource" && hasOwn(block, "resource")) {
		return { type: "resource", resource: block.resource };
	}
	if (block.type === "resource_link" && typeof block.uri === "string") {
		return {
			type: "resource_link",
			uri: block.uri,
			...(typeof block.name === "string" ? { name: block.name } : {}),
			...(typeof block.description === "string" ? { description: block.description } : {}),
			...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
		};
	}
	return { type: "text", text: stringifyJson(block) };
}

function contentToErrorMessage(content: readonly McpMappedContentBlock[]): string {
	const firstText = content.find((block): block is TextContent => block.type === "text");
	return firstText?.text.trim() || "MCP tool returned an error result.";
}

function stripNullTypes(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripNullTypes);
	return isRecord(value) ? stripNullTypesInRecord(value) : value;
}

function stripNullTypesInRecord(value: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (key === "type" && child === null) continue;
		result[key] = stripNullTypes(child);
	}
	return result;
}

/** The first `$ref` that is not local (`#`, `#/pointer`, `#anchor`) or does not resolve inside `root`. */
function findUnresolvedRef(root: Record<string, unknown>): string | undefined {
	const pending: unknown[] = [root];
	while (pending.length > 0) {
		const value = pending.pop();
		if (Array.isArray(value)) {
			pending.push(...value);
			continue;
		}
		if (!isRecord(value)) continue;
		if (typeof value.$ref === "string" && resolveLocalRef(root, value.$ref) === undefined) return value.$ref;
		pending.push(...Object.values(value));
	}
	return undefined;
}

function resolveLocalRef(root: Record<string, unknown>, ref: string): unknown {
	if (ref === "#") return root;
	if (!ref.startsWith("#")) return undefined;
	if (!ref.startsWith("#/")) return findAnchor(root, ref.slice(1));
	let current: unknown = root;
	for (const part of ref
		.slice(2)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))) {
		if (!isRecord(current) || !(part in current)) return undefined;
		current = current[part];
	}
	return current;
}

function findAnchor(root: Record<string, unknown>, anchor: string): unknown {
	const pending: unknown[] = [root];
	while (pending.length > 0) {
		const value = pending.pop();
		if (Array.isArray(value)) pending.push(...value);
		else if (isRecord(value)) {
			if (value.$anchor === anchor) return value;
			pending.push(...Object.values(value));
		}
	}
	return undefined;
}

function stringifyJson(value: unknown): string {
	const text = JSON.stringify(value);
	return text ?? String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
	return Object.getOwnPropertyDescriptor(value, key) !== undefined;
}
