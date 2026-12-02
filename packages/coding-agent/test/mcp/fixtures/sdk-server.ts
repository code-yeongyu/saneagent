import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type {
	CallToolResult,
	GetPromptResult,
	ListPromptsResult,
	ListResourcesResult,
	ListResourceTemplatesResult,
	ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
	CallToolRequestSchema,
	CompleteRequestSchema,
	GetPromptRequestSchema,
	ListPromptsRequestSchema,
	ListResourcesRequestSchema,
	ListResourceTemplatesRequestSchema,
	PingRequestSchema,
	ReadResourceRequestSchema,
	SubscribeRequestSchema,
	UnsubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { passGate, registerListTools } from "./list-tools-gate.ts";
import type { FixtureOptions } from "./options.ts";

const fixturesDir = dirname(fileURLToPath(import.meta.url));

interface JsonSchemaObject {
	type: "object";
	properties?: Record<string, object>;
	required?: string[];
	[key: string]: unknown;
}

interface FixtureTool {
	name: string;
	description: string;
	inputSchema: JsonSchemaObject;
}

export function createFixtureServer(options: FixtureOptions): Server {
	const server = new Server(
		{ name: "senpi-mcp-fixture", version: "0.0.0" },
		{
			capabilities: {
				tools: { listChanged: options.emitListChanged },
				resources: { subscribe: true, listChanged: true },
				prompts: { listChanged: true },
				...(options.noLogging ? {} : { logging: {} }),
				...(options.completions || options.completionsNeverAnswer ? { completions: {} } : {}),
			},
			instructions: options.instructions,
		},
	);
	const tools = buildTools(options);
	const subscribed = new Set<string>();
	let calls = 0;

	server.setRequestHandler(PingRequestSchema, () => {
		incrementCounterFile(options.pingCounterFile);
		if (options.dropPing) return new Promise<never>(() => undefined);
		return {};
	});
	registerListTools(server, options.listToolsGate, tools, options.nullNextCursor);
	server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
		calls++;
		incrementCounterFile(options.callCounterFile);
		if (options.toolCallGate !== undefined) await passGate(options.toolCallGate, "tools/call");
		if (options.slowToolCallMs > 0) {
			await sendProgress(extra, request.params.name);
			await delayToolCall(options, request.params.name, extra.signal);
		}
		if (options.crashDuringToolCall) {
			setTimeout(() => process.exit(42), 1).unref();
			await new Promise<never>(() => undefined);
		}
		const result = await callFixtureTool(request.params.name, request.params.arguments ?? {}, options);
		if (options.emitResourceUpdated) {
			for (const uri of subscribed) await server.sendResourceUpdated({ uri });
		}
		if (options.emitListChanged) {
			await server.sendToolListChanged();
		}
		if (options.crashAfterCalls !== null && calls >= options.crashAfterCalls) {
			setTimeout(() => process.exit(42), 20).unref();
		}
		return result;
	});
	server.setRequestHandler(
		ListResourcesRequestSchema,
		(): ListResourcesResult => ({
			resources: Array.from({ length: options.resourceCount }, (_, index) =>
				index === 0
					? { uri: "fixture://resource/one", name: "fixture-resource", mimeType: "text/plain" }
					: { uri: `fixture://resource/${index + 1}`, name: `fixture-resource-${index + 1}`, mimeType: "text/plain" },
			),
		}),
	);
	const { resourceTemplate } = options;
	if (resourceTemplate !== undefined) {
		server.setRequestHandler(
			ListResourceTemplatesRequestSchema,
			(): ListResourceTemplatesResult => ({
				resourceTemplates: [{ uriTemplate: resourceTemplate, name: "fixture-template", mimeType: "text/plain" }],
			}),
		);
	}
	server.setRequestHandler(SubscribeRequestSchema, (request) => {
		subscribed.add(request.params.uri);
		return {};
	});
	server.setRequestHandler(UnsubscribeRequestSchema, (request) => {
		subscribed.delete(request.params.uri);
		return {};
	});
	if (options.completionsNeverAnswer) {
		server.setRequestHandler(CompleteRequestSchema, () => new Promise<never>(() => undefined));
	} else if (options.completions) {
		server.setRequestHandler(CompleteRequestSchema, (request) => {
			const ref = request.params.ref;
			const refName = ref.type === "ref/prompt" ? ref.name : ref.uri;
			const row = COMPLETION_TABLE[`${refName}:${request.params.argument.name}`];
			const candidates =
				typeof row === "function" ? row(request.params.context?.arguments ?? {}) : (row ?? ([] as const));
			return {
				completion: {
					values: candidates.filter((value) => value.startsWith(request.params.argument.value)),
					hasMore: false,
				},
			};
		});
	}
	server.setRequestHandler(
		ReadResourceRequestSchema,
		(request): ReadResourceResult => ({
			contents: [
				{ uri: request.params.uri, mimeType: "text/plain", text: `resource body for ${request.params.uri}` },
			],
		}),
	);
	server.setRequestHandler(
		ListPromptsRequestSchema,
		(): ListPromptsResult => ({
			prompts: [
				{
					name: "fixture_prompt",
					description: "Fixture prompt with one argument",
					arguments: [{ name: "name", required: true, description: "Name to include" }],
				},
				...(options.codeReviewPrompt
					? [
							{
								name: "code_review",
								description: "Review code",
								arguments: [
									{ name: "language", required: true },
									{ name: "framework", required: false },
								],
							},
						]
					: []),
			],
		}),
	);
	server.setRequestHandler(GetPromptRequestSchema, (request): GetPromptResult => {
		if (request.params.name === "code_review") {
			const args = request.params.arguments ?? {};
			return {
				messages: [
					{ role: "user", content: { type: "text", text: `Review ${args.language} ${args.framework ?? "-"}` } },
				],
			};
		}
		return {
			messages: [
				{
					role: "user",
					content: { type: "text", text: `Hello ${request.params.arguments?.name ?? "fixture"}` },
				},
				...(options.richPromptContent ? richPromptMessages() : []),
			],
		};
	});
	return server;
}

/** `--completions` answers: `<prompt name or template uri>:<argument>` -> candidates, filtered by prefix. */
export const COMPLETION_TABLE: Readonly<
	Record<string, readonly string[] | ((context: Record<string, string>) => readonly string[])>
> = {
	"fixture_prompt:name": ["Ada", "Alice"],
	"code_review:language": ["python", "pytorch", "go", "rust"],
	"code_review:framework": (context) =>
		context.language === "python" ? ["flask", "fastapi", "django"] : ["gin", "actix"],
};

/** One message per non-text PromptMessage content type (`--rich-prompt-content`). */
export const RICH_PROMPT_IMAGE_DATA = Buffer.alloc(3000, 0x89).toString("base64");

function richPromptMessages(): GetPromptResult["messages"] {
	return [
		{
			role: "user",
			content: {
				type: "resource",
				resource: { uri: "fixture://embedded", mimeType: "text/plain", text: "EMBEDDED RESOURCE BODY" },
			},
		},
		{ role: "user", content: { type: "resource_link", uri: "fixture://linked", name: "linked-doc" } },
		{ role: "user", content: { type: "image", data: RICH_PROMPT_IMAGE_DATA, mimeType: "image/png" } },
	];
}

function buildTools(options: FixtureOptions): FixtureTool[] {
	const tools: FixtureTool[] = [];
	for (let index = 1; index <= options.toolCount; index++) {
		tools.push({
			name: `tool_${index}`,
			description: `Generated fixture tool ${index}`,
			inputSchema: richInputSchema(),
		});
	}
	if (options.isErrorTool) {
		tools.push({ name: "iserror_tool", description: "Always returns isError", inputSchema: emptyInputSchema() });
	}
	if (options.hugeOutput) {
		tools.push({
			name: "huge_output_tool",
			description: "Returns deterministic huge output",
			inputSchema: emptyInputSchema(),
		});
	}
	if (options.binaryOutputTool) {
		tools.push({
			name: "binary_output_tool",
			description: "Returns deterministic binary image output",
			inputSchema: emptyInputSchema(),
		});
	}
	if (options.refTools) {
		const refTool = (name: string, ref: string, defs: Record<string, object> = {}): FixtureTool => ({
			name,
			description: `Input schema with $ref ${ref}`,
			inputSchema: { type: "object", properties: { node: { $ref: ref }, limit: { type: "integer" } }, $defs: defs },
		});
		tools.push(
			refTool("ref_recursive", "#/$defs/Node", {
				Node: {
					type: "object",
					properties: { value: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/Node" } } },
				},
			}),
			refTool("ref_external", "https://example.invalid/node.json"),
			refTool("ref_dangling", "#/$defs/Missing"),
		);
	}
	if (options.hugeSchemaTool) {
		tools.push({
			name: "huge_schema_tool",
			description: "Carries the nasty JSON Schema corpus fixture",
			inputSchema: readHugeSchema(),
		});
	}
	return tools;
}

function richInputSchema(): JsonSchemaObject {
	return {
		type: "object",
		properties: {
			value: { type: "string", format: "uri-reference", description: "Echo value" },
			mode: { type: "string", enum: ["alpha", "beta"], description: "Fixture enum" },
			nested: {
				oneOf: [
					{ type: "object", properties: { count: { type: "integer", minimum: 0 } }, required: ["count"] },
					{ type: "object", properties: { flag: { type: "boolean" } }, required: ["flag"] },
				],
			},
		},
		required: [],
	};
}

function emptyInputSchema(): JsonSchemaObject {
	return { type: "object", properties: {}, required: [] };
}

function readHugeSchema(): JsonSchemaObject {
	return JSON.parse(readFileSync(join(fixturesDir, "schema", "nasty-input.schema.json"), "utf8")) as JsonSchemaObject;
}

async function sendProgress(
	extra: Parameters<Parameters<Server["setRequestHandler"]>[1]>[1],
	toolName: string,
): Promise<void> {
	const progressToken = extra._meta?.progressToken;
	if (progressToken === undefined) return;
	await extra.sendNotification({
		method: "notifications/progress",
		params: { progress: 1, progressToken, total: 2, message: `running ${toolName}` },
	});
}

function delayToolCall(options: FixtureOptions, toolName: string, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, options.slowToolCallMs);
		const onAbort = (): void => {
			clearTimeout(timer);
			if (options.cancelLogFile !== undefined) appendFileSync(options.cancelLogFile, `cancelled ${toolName}\n`);
			reject(new Error(`cancelled ${toolName}`));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function callFixtureTool(
	name: string,
	args: Record<string, unknown>,
	options: FixtureOptions,
): Promise<CallToolResult> {
	if (name === "iserror_tool") {
		return { isError: true, content: [{ type: "text", text: "fixture isError result" }] };
	}
	if (name === "huge_output_tool" && options.hugeOutput) {
		return { content: [{ type: "text", text: hugeOutput(options.hugeOutput.bytes, options.hugeOutput.lines) }] };
	}
	if (name === "binary_output_tool" && options.binaryOutputTool) {
		return {
			content: [{ type: "image", data: Buffer.alloc(65_536, 0x89).toString("base64"), mimeType: "image/png" }],
		};
	}
	if (!name.startsWith("tool_")) {
		return { isError: true, content: [{ type: "text", text: `unknown fixture tool: ${name}` }] };
	}
	return {
		content: [
			{
				type: "text",
				text: `fixture ${name} value=${stringArg(args.value, "ok")} mode=${stringArg(args.mode, "alpha")}`,
			},
		],
	};
}

function stringArg(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

function incrementCounterFile(counterFile: string | undefined): void {
	if (counterFile === undefined) return;
	let current = 0;
	try {
		current = Number(readFileSync(counterFile, "utf8").trim()) || 0;
	} catch (error) {
		if (!isNodeErrorCode(error, "ENOENT")) throw error;
	}
	writeFileSync(counterFile, `${current + 1}\n`);
}

function isNodeErrorCode(error: unknown, code: string): error is Error & { code: string } {
	return error instanceof Error && "code" in error && error.code === code;
}

function hugeOutput(bytes: number, lines: number): string {
	const lineCount = Math.max(1, lines);
	const line = "x".repeat(Math.max(1, Math.floor(bytes / lineCount)));
	return Array.from({ length: lineCount }, () => line)
		.join("\n")
		.slice(0, bytes);
}
