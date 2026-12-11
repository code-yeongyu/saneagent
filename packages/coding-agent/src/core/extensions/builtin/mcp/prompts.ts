// MCP prompts → slash commands (todo 40).
//
// Every prompt a connected server lists becomes a `/mcp:<server>:<prompt>`
// senpi command. Declared arguments may be typed inline (declared order,
// space separated, double quotes for values with spaces) and are completed
// through completion/complete (D-48); the rest are collected through
// ctx.ui.input (a required argument left empty aborts with a notice; optional
// arguments may be left empty). It then calls prompts/get and injects the
// flattened returned messages into the input editor (senpi command semantics:
// the user reviews and submits). Registration re-runs on every catalog
// generation (senpi#7249), so a prompt that arrives after attach still becomes a
// command. A handler reads its prompt from the live catalog when it runs, so it
// uses the server's current arguments. A prompt the server stopped offering keeps
// its command name, since commands cannot be unregistered, and invoking it says so.
// Dedup is per registrar (one extension instance's `pi`): two runners sharing a
// service, or a replacement runner after reload, each get their own commands.

import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionUIContext } from "../../types.ts";
import type { McpCachedServerCatalog } from "./catalog-cache.ts";
import type { ServerConnection } from "./connection.ts";
import { completeMcpArgument } from "./completion.ts";
import { createMcpLogger } from "./log.ts";
import { noteMcpListAccess } from "./notifications.ts";
import type { McpService } from "./service.ts";
import { type McpRequestOrigin, mcpRequestOptions } from "./request-origin.ts";
import { ensureMcpToolCallConnection } from "./health.ts";

export interface McpPromptServer {
	readonly ensureFresh?: () => Promise<void>;
	readonly requestOrigin?: () => McpRequestOrigin | undefined;
	readonly bindPresentation?: (ui: ExtensionUIContext) => void;
	readonly server: string;
	readonly connection: ServerConnection;
	readonly requestTimeoutMs?: number;
	readonly prompts: NonNullable<McpCachedServerCatalog["prompts"]>;
}

type CommandRegistrar = Pick<ExtensionAPI, "registerCommand">;

/** Command name -> description, per registrar. A new extension instance is a new key. */
const registeredByRegistrar = new WeakMap<CommandRegistrar, Map<string, string>>();

/** The prompt commands this registrar holds, live (read by the TUI autocomplete wrapper). */
export function registeredMcpPromptCommands(pi: CommandRegistrar): ReadonlyMap<string, string> {
	return registeredByRegistrar.get(pi) ?? new Map();
}

type LiveCatalog = () => readonly McpPromptServer[];
type McpPromptRegistry = Pick<McpService, "getMcpPromptServers" | "onMcpRegistrationChanged">;

/** Registers this session's prompt commands now and after every later catalog generation. */
export function createMcpPromptCommandSync(
	service: McpPromptRegistry,
	pi: CommandRegistrar,
): { register(): void; dispose(): void } {
	const current: LiveCatalog = () => service.getMcpPromptServers(pi);
	const register = (): void => {
		registerMcpPromptCommands(pi, current(), current);
	};
	const dispose = service.onMcpRegistrationChanged(register);
	return { register, dispose };
}

export function registerMcpPromptCommands(
	pi: CommandRegistrar,
	servers: readonly McpPromptServer[],
	current?: LiveCatalog,
): string[] {
	let registered = registeredByRegistrar.get(pi);
	if (registered === undefined) {
		registered = new Map();
		registeredByRegistrar.set(pi, registered);
	}
	const added: string[] = [];
	for (const server of servers) {
		noteMcpListAccess(server.connection, ["prompts"]);
		for (const prompt of server.prompts) {
			const commandName = `mcp:${server.server}:${prompt.name}`;
			if (registered.has(commandName)) continue;
			const description = prompt.description ?? `MCP prompt ${prompt.name} from ${server.server}`;
			registered.set(commandName, description);
			added.push(commandName);
			const declared = prompt.arguments ?? [];
			pi.registerCommand(commandName, {
				description,
				...(declared.length === 0
					? {}
					: {
							argumentHint: declared
								.map((argument) => (argument.required ? `<${argument.name}>` : `[${argument.name}]`))
								.join(" "),
							requiresArguments: false,
							getArgumentCompletions: (prefix: string) => {
								const live = livePrompt(server, prompt, current);
								return live === undefined
									? Promise.resolve(null)
									: completePromptArgument(live.server, live.prompt, prefix);
							},
						}),
				handler: async (args, ctx) => {
					const live = livePrompt(server, prompt, current);
					if (live === undefined) {
						ctx.ui.notify(`MCP prompt ${prompt.name} is no longer offered by ${server.server}.`, "warning");
						return;
					}
					try {
						live.server.bindPresentation?.(ctx.ui);
						const liveDeclared = live.prompt.arguments ?? [];
						const inline = splitPromptArguments(args);
						const given = inline.current === undefined ? inline.complete : [...inline.complete, inline.current];
						if (given.length > liveDeclared.length) {
							ctx.ui.notify(
								`MCP prompt ${live.prompt.name} takes ${liveDeclared.length} argument(s), got ${given.length}; quote values that contain spaces.`,
								"warning",
							);
							return;
						}
						const collected = await collectPromptArguments(liveDeclared, given, ctx);
						if (collected === undefined) return;
						await live.server.connection.admitRequest();
						if (live.server.requestOrigin) {
							await ensureMcpToolCallConnection(live.server.connection, live.server.ensureFresh);
						}
						const result = await live.server.connection.client.getPrompt(
							{ arguments: collected, name: live.prompt.name },
							mcpRequestOptions(live.server.requestOrigin?.(), { timeout: live.server.requestTimeoutMs }),
						);
						ctx.ui.setEditorText(flattenPromptMessages(result.messages));
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						createMcpLogger(server.server).warn(`prompt ${prompt.name} failed: ${message}`);
						ctx.ui.notify(`MCP prompt ${prompt.name} failed: ${message}`, "error");
					}
				},
			});
		}
	}
	return added;
}

type PromptEntry = McpPromptServer["prompts"][number];

/** The server and prompt a command should use now: the live catalog's entry by name, or the registered one. */
function livePrompt(
	server: McpPromptServer,
	prompt: PromptEntry,
	current: LiveCatalog | undefined,
): { server: McpPromptServer; prompt: PromptEntry } | undefined {
	if (current === undefined) return { server, prompt };
	const liveServer = current().find((candidate) => candidate.server === server.server);
	const liveEntry = liveServer?.prompts.find((candidate) => candidate.name === prompt.name);
	return liveServer && liveEntry ? { server: liveServer, prompt: liveEntry } : undefined;
}

/**
 * Inline prompt arguments: declared order, whitespace separated, double quotes around values
 * with spaces. `current` is the token the text ends in (undefined after trailing whitespace) and
 * `currentStart` the offset where it begins, so a completion can replace just that token.
 */
function splitPromptArguments(text: string): { complete: string[]; current: string | undefined; currentStart: number } {
	const complete: string[] = [];
	let current: string | undefined;
	let currentStart = text.length;
	let quoted = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		if (!quoted && /\s/.test(char)) {
			if (current !== undefined) complete.push(current);
			current = undefined;
			currentStart = text.length;
			continue;
		}
		if (current === undefined) {
			current = "";
			currentStart = index;
		}
		if (char === '"') quoted = !quoted;
		else current += char;
	}
	return { complete, current, currentStart };
}

async function completePromptArgument(
	server: McpPromptServer,
	prompt: PromptEntry,
	prefix: string,
): Promise<AutocompleteItem[] | null> {
	const declared = prompt.arguments ?? [];
	const { complete, current, currentStart } = splitPromptArguments(prefix);
	const argument = declared[complete.length];
	if (argument === undefined) return null;
	const typed = Object.fromEntries(complete.map((value, index) => [declared[index]?.name ?? "", value]));
	const values = await completeMcpArgument(
		server.connection,
		{
			ref: { type: "ref/prompt", name: prompt.name },
			argument: { name: argument.name, value: current ?? "" },
			...(complete.length === 0 ? {} : { context: { arguments: typed } }),
		},
		{ requestOrigin: server.requestOrigin?.() },
	);
	const head = prefix.slice(0, currentStart);
	return values.map((value) => ({ value: `${head}${/\s/.test(value) ? `"${value}"` : value}`, label: value }));
}

async function collectPromptArguments(
	declared: NonNullable<PromptEntry["arguments"]>,
	inline: readonly string[],
	ctx: ExtensionCommandContext,
): Promise<Record<string, string> | undefined> {
	const collected: Record<string, string> = {};
	for (const [index, argument] of declared.entries()) {
		const given = inline[index];
		if (given !== undefined && given.length > 0) {
			collected[argument.name] = given;
			continue;
		}
		const title = `${argument.name}${argument.required ? "" : " (optional)"}`;
		const value = await ctx.ui.input(title, argument.description);
		if (value !== undefined && value.length > 0) {
			collected[argument.name] = value;
			continue;
		}
		if (argument.required) {
			ctx.ui.notify(`MCP prompt cancelled: required argument '${argument.name}' not provided.`, "warning");
			return undefined;
		}
	}
	return collected;
}

function flattenPromptMessages(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
	return messages
		.map((message) => {
			const blocks = Array.isArray(message.content) ? message.content : [message.content];
			const text = blocks.map(promptContentText).join("\n");
			return messages.length > 1 ? `${message.role}: ${text}` : text;
		})
		.join("\n\n");
}

/** Editor text for one PromptMessage content block; base64 payloads never reach the editor. */
function promptContentText(content: unknown): string {
	if (!isRecord(content)) return "[unsupported MCP content]";
	switch (content.type) {
		case "text":
			return typeof content.text === "string" ? content.text : "";
		case "resource": {
			const resource = isRecord(content.resource) ? content.resource : {};
			const uri = typeof resource.uri === "string" ? resource.uri : "";
			if (typeof resource.text === "string") return `[resource ${uri}]\n${resource.text}`;
			return `[binary resource ${uri} (${mimeTypeOf(resource)}, ${base64Bytes(resource.blob)} bytes)]`;
		}
		case "resource_link": {
			const label = typeof content.name === "string" ? content.name : content.title;
			return `${typeof label === "string" ? label : ""}: ${typeof content.uri === "string" ? content.uri : ""}`;
		}
		case "image":
		case "audio":
			return `[${content.type} ${mimeTypeOf(content)}, ${base64Bytes(content.data)} bytes]`;
		default:
			return `[unsupported MCP content ${typeof content.type === "string" ? content.type : "unknown"}]`;
	}
}

function mimeTypeOf(value: Record<string, unknown>): string {
	return typeof value.mimeType === "string" ? value.mimeType : "unknown";
}

/** Decoded length of a base64 payload. */
function base64Bytes(data: unknown): number {
	return typeof data === "string" ? Buffer.byteLength(data, "base64") : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
