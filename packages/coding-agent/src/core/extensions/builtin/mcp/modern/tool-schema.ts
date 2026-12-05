import { createRequire } from "node:module";
import { Ajv, type AnySchemaObject, type ValidateFunction } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { McpJsonSchema, McpListedTool } from "../tool-contracts.ts";

export type SchemaErrorCode =
	| "MCP_SCHEMA_UNSUPPORTED_DIALECT"
	| "MCP_SCHEMA_INVALID"
	| "MCP_SCHEMA_UNRESOLVED_REF"
	| "MCP_SCHEMA_LIMIT"
	| "MCP_OUTPUT_SCHEMA_MISMATCH";
export class McpToolSchemaError extends Error {
	readonly code: SchemaErrorCode;
	constructor(code: SchemaErrorCode, message: string) {
		super(message);
		this.name = "McpToolSchemaError";
		this.code = code;
	}
}

// Keyed by dialect and content, not identity: every catalog cache read parses fresh schema objects, and
// recompiling a large catalog on each read blocked startup for seconds. Failures are kept too: an invalid tool
// must not retry compilation on every invocation.
const validators = new Map<string, ValidateFunction | McpToolSchemaError>();
const ajvOptions = {
	strict: false,
	validateFormats: false,
	allErrors: false,
	inlineRefs: false,
	addUsedSchema: false,
} as const;

type Dialect = "2020-12" | "2019-09" | "draft-07" | "draft-06";
/** `$schema` URIs (without a trailing `#`) of the supported dialects; an absent `$schema` means 2020-12. */
const dialects: ReadonlyMap<string, Dialect> = new Map([
	["https://json-schema.org/draft/2020-12/schema", "2020-12"],
	["https://json-schema.org/draft/2019-09/schema", "2019-09"],
	["http://json-schema.org/draft-07/schema", "draft-07"],
	["http://json-schema.org/draft-06/schema", "draft-06"],
]);
/** One shared compiler per dialect, created on first use. */
const compilers = new Map<Dialect, Ajv>();

function compilerFor(dialect: Dialect): Ajv {
	const existing = compilers.get(dialect);
	if (existing !== undefined) return existing;
	const created = createCompiler(dialect);
	compilers.set(dialect, created);
	return created;
}

function createCompiler(dialect: Dialect): Ajv {
	switch (dialect) {
		case "2020-12":
			return new Ajv2020(ajvOptions);
		case "2019-09":
			return new Ajv2019(ajvOptions);
		case "draft-07":
			return new Ajv(ajvOptions);
		case "draft-06": {
			const compiler = new Ajv(ajvOptions);
			// Ajv bundles the draft-06 meta-schema as JSON only; it is added locally, never fetched.
			const metaSchema: unknown = createRequire(import.meta.url)("ajv/dist/refs/json-schema-draft-06.json");
			if (!isSchemaObject(metaSchema)) throw new Error("Ajv draft-06 meta-schema is missing.");
			compiler.addMetaSchema(metaSchema);
			return compiler;
		}
	}
}

function schemaDialect(schema: McpJsonSchema): Dialect {
	if (typeof schema === "boolean" || schema.$schema === undefined) return "2020-12";
	const uri = typeof schema.$schema === "string" ? schema.$schema.replace(/#$/, "") : undefined;
	const dialect = uri === undefined ? undefined : dialects.get(uri);
	if (dialect === undefined) {
		throw new McpToolSchemaError(
			"MCP_SCHEMA_UNSUPPORTED_DIALECT",
			"Modern MCP supports JSON Schema 2020-12, 2019-09, draft-07 and draft-06.",
		);
	}
	return dialect;
}

/** No coercion/default insertion/removal, no network resolver, no shared $id namespace. */
export function compileModernSchema(schema: McpJsonSchema): ValidateFunction {
	checkBounds(schema);
	const dialect = schemaDialect(schema);
	const key = `${dialect}\0${JSON.stringify(schema)}`;
	let cached = validators.get(key);
	if (cached === undefined) {
		const compiler = compilerFor(dialect);
		try {
			if (typeof schema !== "boolean" && schema.$async !== undefined)
				throw new McpToolSchemaError("MCP_SCHEMA_INVALID", "Async schemas are unsupported.");
			cached = compiler.compile(schema);
		} catch (error) {
			cached =
				error instanceof McpToolSchemaError
					? error
					: new McpToolSchemaError("MCP_SCHEMA_INVALID", "Invalid MCP schema or unresolved schema reference.");
		} finally {
			// addUsedSchema:false alone leaves nested $id/$anchor aliases behind.
			// Compiled functions retain their local refs; only the shared compiler is cleared.
			compiler.removeSchema();
		}
		validators.set(key, cached);
	}
	if (cached instanceof McpToolSchemaError) throw cached;
	return cached;
}

/** Why one modern tool definition is unusable, or undefined when both of its schemas compile. */
export function modernToolSchemaProblem(
	tool: Pick<McpListedTool, "inputSchema" | "outputSchema">,
): McpToolSchemaError | undefined {
	try {
		compileModernSchema(tool.inputSchema);
		if (tool.outputSchema !== undefined) compileModernSchema(tool.outputSchema);
		return undefined;
	} catch (error) {
		if (error instanceof McpToolSchemaError) return error;
		throw error;
	}
}

function isSchemaObject(value: unknown): value is AnySchemaObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkBounds(schema: McpJsonSchema): void {
	const pending: Array<{ value: unknown; depth: number }> = [{ value: schema, depth: 0 }];
	let nodes = 0;
	while (pending.length > 0) {
		const current = pending.pop();
		if (current === undefined) break;
		if (++nodes > 16_384 || current.depth > 64) {
			throw new McpToolSchemaError("MCP_SCHEMA_LIMIT", "MCP schema exceeds the depth or node limit.");
		}
		if (current.value !== null && typeof current.value === "object") {
			for (const value of Object.values(current.value)) pending.push({ value, depth: current.depth + 1 });
		}
	}
}
