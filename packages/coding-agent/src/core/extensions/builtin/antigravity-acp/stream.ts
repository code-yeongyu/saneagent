import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as piAi from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	ImageContent,
	JsonObject,
	Message,
	Model,
	SimpleStreamOptions,
	TextContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { type AcpContentBlock, type AcpPromptUsage, AcpRpcError, isCanonicalBridgeToolName } from "./acp-client.ts";
import type { BridgeCallResult, BridgeTool } from "./bridge-server.ts";
import { BRIDGE_TOOL_PREFIX } from "./constants.ts";
import { resolveAgyModelTarget } from "./models.ts";
import {
	type PromptRenderOptions,
	renderBootstrapBlocks,
	renderLateToolResultBlocks,
	renderUserTurnBlocks,
} from "./prompt.ts";
import {
	type AgySession,
	type AgySessionBinding,
	type AgySessionEvent,
	applyConfigOptionUpdate,
	armHoldTimer,
	assistantMessageDigest,
	cancelTurn,
	clearHoldTimer,
	closeSession,
	configureSessionModel,
	decideContinuity,
	detachParkedTools,
	findContinuationDeltaStart,
	getBinding,
	getSession,
	invalidateSessionControls,
	messageAnchorDigest,
	messagePrefixDigest,
	prepareAgySession,
	refreshSessionConfig,
	rememberSessionBinding,
	sendPrompt,
	sessionNeedsControlReconfiguration,
	startAgySession,
} from "./session.ts";
import { type AntigravityAcpSettings, DEFAULT_ANTIGRAVITY_AUTH_METHOD } from "./settings.ts";

/**
 * agy keeps a few harmless internal bookkeeping/resource tools even when `tools: []` and
 * `excludeDefaultComponents: true` are configured. Every other non-bridge builtin is refused.
 */
const AGY_TOOLS_WITHOUT_HOST_EFFECT: ReadonlySet<string> = new Set([
	"call_mcp_tool",
	"manage_task",
	"finish",
	"list_resources",
	"read_resource",
]);

const AUTH_GUIDANCE =
	'Antigravity CLI authentication failed. Configure GEMINI_API_KEY (authMethod: "gemini-api-key") or GOOGLE_CLOUD_PROJECT (authMethod: "agent-platform"), or verify your local agy CLI configuration, then retry.';

export const MAX_BRIDGE_TOOLS_BYTES = 28_000;
const DEFAULT_TOOL_BATCH_COALESCE_MS = 15;

type CompactionPass = {
	readonly topDescriptionMax: number;
	readonly nestedDescriptionMax: number;
	readonly dropNestedDescriptions: boolean;
};

const COMPACTION_PASSES: readonly CompactionPass[] = [
	{ topDescriptionMax: 240, nestedDescriptionMax: 160, dropNestedDescriptions: false },
	{ topDescriptionMax: 120, nestedDescriptionMax: 60, dropNestedDescriptions: false },
	{ topDescriptionMax: 80, nestedDescriptionMax: 0, dropNestedDescriptions: true },
];

// agy streams quota retry notices as plain text/thinking lines before retrying itself.
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b/;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;

export type AntigravityBinding = AgySessionBinding;

export type AntigravityStreamDeps = {
	readonly getCwd?: () => string;
	readonly resolveExecutable: (settings: AntigravityAcpSettings) => string;
	readonly loadSettings: (cwd: string) => AntigravityAcpSettings;
	readonly agentDir: string;
	readonly acpArgs?: readonly string[];
	readonly holdLimitMs?: number;
	readonly cancelTimeoutMs?: number;
	readonly toolBatchCoalesceMs?: number;
	readonly discoveredTools?: (key: string) => readonly Tool[];
	readonly formatToolResultContent?: (
		key: string,
		message: ToolResultMessage,
	) => readonly (TextContent | ImageContent)[];
	readonly onSessionKey?: (key: string) => void;
	readonly onBinding?: (key: string, binding: AntigravityBinding) => void;
};

export type AcpPromptPayload = {
	readonly sessionId: string;
	readonly prompt: readonly AcpContentBlock[];
};

type ExpectedTurnControls = {
	readonly configModelId: string;
	readonly thoughtLevel: string | undefined;
	readonly activeThoughtLevel: string | undefined;
	readonly thoughtControlPresent: boolean;
};

type ExtractedContext = {
	readonly systemPrompt: string;
	readonly messages: readonly Message[];
	readonly tools: readonly Tool[];
};

function extractContext(input: TranscriptContext | Context): ExtractedContext {
	const rawMessages = input.messages ?? [];
	const hasSystem = rawMessages.some((m) => m.role === "system");
	if (
		hasSystem &&
		typeof piAi.collapseSystemMessages === "function" &&
		typeof piAi.getInitialSystemMessage === "function" &&
		typeof piAi.getCurrentSystemPrompt === "function" &&
		typeof piAi.getCurrentTools === "function"
	) {
		const transcript = piAi.collapseSystemMessages(input as TranscriptContext);
		const head = piAi.getInitialSystemMessage(transcript.messages);
		const messages = transcript.messages.filter((m) => m.role !== "system");
		const systemPrompt = head ? piAi.getCurrentSystemPrompt(transcript.messages) : "";
		let tools = head ? piAi.getCurrentTools(transcript.messages) : [];
		if (input.activeToolNames !== undefined) {
			const allowed = new Set(input.activeToolNames);
			tools = tools.filter((t) => allowed.has(t.name));
		}
		return { systemPrompt, messages, tools };
	}
	const legacy = input as Context;
	let tools = legacy.tools ?? [];
	if (input.activeToolNames !== undefined) {
		const allowed = new Set(input.activeToolNames);
		tools = tools.filter((t) => allowed.has(t.name));
	}
	return {
		systemPrompt: legacy.systemPrompt ?? "",
		messages: rawMessages,
		tools,
	};
}

export function createAntigravityStream(
	deps: AntigravityStreamDeps,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	return (model, context, options) => {
		const stream = piAi.createAssistantMessageEventStream();
		void runStream(stream, model, context, options, deps);
		return stream;
	};
}

type StreamState = {
	readonly stream: AssistantMessageEventStream;
	readonly output: AssistantMessage;
	readonly model: Model<Api>;
	openTextIndex: number | undefined;
	openThinkingIndex: number | undefined;
	heldNotice: { kind: "text" | "thinking"; text: string } | undefined;
};

async function runStream(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	rawContext: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	deps: AntigravityStreamDeps,
): Promise<void> {
	const initialTarget = resolveAgyModelTarget(model.id, options?.reasoning);
	const output = emptyOutput(model, initialTarget.agyModelId, initialTarget.thinkingTier);
	const state: StreamState = {
		stream,
		output,
		model,
		openTextIndex: undefined,
		openThinkingIndex: undefined,
		heldNotice: undefined,
	};
	let session: AgySession | undefined;
	let ephemeral = false;
	let completed = false;
	try {
		if (options?.signal?.aborted) throw abortError(options.signal);
		const projectCwd = options?.cwd ?? deps.getCwd?.() ?? process.cwd();
		const settings = deps.loadSettings(projectCwd);
		if (settings.invalidAuthMethod !== undefined) {
			throw new Error(
				`Unsupported antigravity-acp authMethod "${settings.invalidAuthMethod}". Supported values: "gemini-api-key", "agent-platform".`,
			);
		}
		const executable = deps.resolveExecutable(settings);
		const extracted = extractContext(rawContext);
		const requestedSessionId = options?.sessionId;
		ephemeral = options?.streamKind !== "main" || requestedSessionId === undefined || options.toolChoice === "none";

		const key = ephemeral ? `aux-${randomUUID()}` : requestedSessionId;
		if (key === undefined) throw new Error("Antigravity main streams require a session id.");
		deps.onSessionKey?.(key);
		const formatToolResult = deps.formatToolResultContent;
		const promptOptions: PromptRenderOptions | undefined =
			formatToolResult === undefined
				? undefined
				: {
						formatToolResultContent: (message) => formatToolResult(key, message),
					};
		const tools = ephemeral ? [] : bridgeTools(extracted.tools, deps.discoveredTools?.(key) ?? []);
		const prepared = await prepareAgySession({
			key,
			agentDir: deps.agentDir,
			systemPrompt: extracted.systemPrompt,
			projectCwd,
			tools,
		});

		const inFlightDetach = getSession(key)?.detaching;
		if (inFlightDetach !== undefined) {
			await inFlightDetach;
			if (options?.signal?.aborted) throw abortError(options.signal);
		}

		const existing = getSession(key);
		const binding = getBinding(key);
		const syncedCount = existing?.syncedCount ?? binding?.syncedCount ?? 0;
		const pendingToolResultStart = findPendingToolResultStart(extracted.messages, existing, syncedCount);
		const beginsWithPendingToolResult = pendingToolResultStart !== undefined;
		const trailingAfterSynced = extracted.messages.slice(Math.min(syncedCount, extracted.messages.length));

		if (
			existing !== undefined &&
			(existing.queue.size > 0 || existing.queue.hasDetached()) &&
			!beginsWithPendingToolResult &&
			trailingAfterSynced.some((message) => message.role === "user")
		) {
			closeSession(key, "interrupted by the user", { keepConversation: true });
		}

		const live = getSession(key);
		const currentBinding = getBinding(key);
		const deltaStart = ephemeral ? undefined : findContinuationDeltaStart(extracted.messages, currentBinding);
		let decision = ephemeral
			? "bootstrap"
			: decideContinuity({
					live: live !== undefined && !live.exited,
					conversationId: live?.conversationId ?? currentBinding?.conversationId,
					prefixMatches: deltaStart !== undefined,
					resumeMode: settings.resumeMode ?? "auto",
					hasPendingCalls: live !== undefined && !live.exited && (live.queue.size > 0 || live.queue.hasDetached()),
					beginsWithPendingToolResult,
				});

		let expectedPromptSeq: number;
		let expectedControls: ExpectedTurnControls;

		if (decision === "resolve-tools") {
			session = live;
			if (session === undefined) throw new Error("Antigravity continuity selected a missing resident session.");
			clearHoldTimer(session);
			const toolsChanged = session.toolsHash !== prepared.workspace.toolsHash;
			const systemPromptChanged = session.systemPromptHash !== prepared.workspace.systemPromptHash;
			const controlsChanged = sessionNeedsControlReconfiguration(session, model.id, options?.reasoning);
			if (pendingToolResultStart === undefined) {
				throw new Error("Antigravity continuity selected parked resolution without a pending tool result.");
			}
			const pendingSlice = extracted.messages.slice(pendingToolResultStart);
			let detachedDuringTransition = false;
			let snapshotResolution:
				| { readonly results: readonly ToolResultMessage[]; readonly steering: readonly Message[] }
				| undefined;

			if ((toolsChanged || controlsChanged) && session.queue.size > 0) {
				snapshotResolution = collectPendingToolMessages(session, pendingSlice);
				const detachedCleanly = await detachParkedTools(
					session,
					toolsChanged
						? "Host tool list changed; refreshing session config and delivering tool results in the follow-up prompt."
						: "Model or reasoning settings changed; cancelling active turn to reconfigure controls and deliver tool results in the follow-up prompt.",
				);
				if (!detachedCleanly) {
					detachedDuringTransition = true;
				}
			}

			let resolution: ToolResolution;
			if (detachedDuringTransition) {
				if (snapshotResolution === undefined) {
					throw new Error("Antigravity lost pending tool results after cancel timeout.");
				}
				resolution = {
					mode: "detached",
					results: snapshotResolution.results,
					steering: snapshotResolution.steering,
				};
			} else {
				session.tools = tools;
				session.lastUsedAt = Date.now();
				session.turnActive = true;
				resolution = resolvePendingTools(session, pendingSlice, promptOptions);
			}

			if (resolution.mode === "parked") {
				output.responseModel = session.modelId;
				if (session.activeThoughtLevel !== undefined) output.providerThinkingLevel = session.activeThoughtLevel;
				else delete output.providerThinkingLevel;
				expectedPromptSeq = session.promptSeq;
				expectedControls = {
					configModelId: session.activeConfigModel ?? initialTarget.configModelId,
					thoughtLevel: initialTarget.thoughtLevel,
					activeThoughtLevel: session.activeThoughtLevel,
					thoughtControlPresent: session.thoughtControlPresent === true,
				};
				stream.push({ type: "start", partial: output });
			} else {
				let fellBackToFreshSession = false;
				const refreshed = detachedDuringTransition
					? false
					: await refreshSessionConfig(session, prepared.workspace, tools, options?.signal);
				if (!refreshed) {
					if (!detachedDuringTransition) {
						closeSession(key, "config_refresh_failed", { keepConversation: true });
					}
					const resumeConversationId =
						(settings.resumeMode ?? "auto") === "auto" ? currentBinding?.conversationId : undefined;
					session = await startAgySession({
						prepared,
						executable,
						acpArgs: deps.acpArgs,
						modelId: initialTarget.agyModelId,
						...(resumeConversationId === undefined ? {} : { conversationId: resumeConversationId }),
						tools,
						authMethod: settings.authMethod ?? DEFAULT_ANTIGRAVITY_AUTH_METHOD,
						holdLimitMs: deps.holdLimitMs,
						cancelTimeoutMs: deps.cancelTimeoutMs,
						signal: options?.signal,
					});
					session.turnActive = true;
					if (!session.resumedFromConversation) {
						fellBackToFreshSession = true;
						session.syncedCount = 0;
						session.prefixDigest = messagePrefixDigest([]);
						session.lastAssistantDigest = undefined;
						session.lastInputDigest = undefined;
					}
				}
				const target = await configureSessionModel(session, model.id, options?.reasoning, options?.signal);
				output.responseModel = target.agyModelId;
				if (target.thinkingTier !== undefined) output.providerThinkingLevel = target.thinkingTier;
				else delete output.providerThinkingLevel;
				expectedControls = {
					configModelId: target.configModelId,
					thoughtLevel: target.thoughtLevel,
					activeThoughtLevel: session.activeThoughtLevel,
					thoughtControlPresent: session.thoughtControlPresent === true,
				};
				const blocks = fellBackToFreshSession
					? renderBootstrapBlocks(...splitBootstrapMessages(extracted.messages), promptOptions)
					: renderLateToolResultBlocks(resolution.results, resolution.steering, {
							reason: toolsChanged || systemPromptChanged ? "config-refresh" : "timeout",
							...promptOptions,
						});
				expectedPromptSeq = await dispatchPrompt(session, blocks, model, options);
				stream.push({ type: "start", partial: output });
			}
		} else {
			if (decision === "delta" && live !== undefined) {
				const refreshed = await refreshSessionConfig(live, prepared.workspace, tools, options?.signal);
				if (refreshed) {
					session = live;
				} else {
					closeSession(key, "config_refresh_failed", { keepConversation: true });
					decision =
						currentBinding?.conversationId !== undefined && (settings.resumeMode ?? "auto") === "auto"
							? "reattach"
							: "bootstrap";
				}
			}

			if (session === undefined) {
				if (live !== undefined) closeSession(key, "continuity_restart", { keepConversation: true });
				const conversationId = decision === "reattach" ? currentBinding?.conversationId : undefined;
				session = await startAgySession({
					prepared,
					executable,
					acpArgs: deps.acpArgs,
					modelId: initialTarget.agyModelId,
					...(conversationId === undefined ? {} : { conversationId }),
					tools,
					authMethod: settings.authMethod ?? DEFAULT_ANTIGRAVITY_AUTH_METHOD,
					holdLimitMs: deps.holdLimitMs,
					cancelTimeoutMs: deps.cancelTimeoutMs,
					signal: options?.signal,
				});
				if (decision === "reattach" && !session.resumedFromConversation) {
					decision = "bootstrap";
				}
				if (decision === "bootstrap") {
					session.syncedCount = 0;
					session.prefixDigest = messagePrefixDigest([]);
					session.lastAssistantDigest = undefined;
					session.lastInputDigest = undefined;
				}
			}

			session.turnActive = true;
			const target = await configureSessionModel(session, model.id, options?.reasoning, options?.signal);
			output.responseModel = target.agyModelId;
			if (target.thinkingTier !== undefined) output.providerThinkingLevel = target.thinkingTier;
			else delete output.providerThinkingLevel;
			expectedControls = {
				configModelId: target.configModelId,
				thoughtLevel: target.thoughtLevel,
				activeThoughtLevel: session.activeThoughtLevel,
				thoughtControlPresent: session.thoughtControlPresent === true,
			};

			const blocks =
				decision === "bootstrap" || deltaStart === undefined
					? renderBootstrapBlocks(...splitBootstrapMessages(extracted.messages), promptOptions)
					: renderUserTurnBlocks(extracted.messages.slice(deltaStart), promptOptions);
			expectedPromptSeq = await dispatchPrompt(session, blocks, model, options);
			stream.push({ type: "start", partial: output });
		}

		await pumpTurn(
			state,
			session,
			expectedPromptSeq,
			expectedControls,
			options?.signal,
			deps.toolBatchCoalesceMs ?? DEFAULT_TOOL_BATCH_COALESCE_MS,
		);

		if (
			!ephemeral &&
			(output.stopReason === "stop" || output.stopReason === "length" || output.stopReason === "toolUse")
		) {
			session.syncedCount = extracted.messages.length + 1;
			session.prefixDigest = messagePrefixDigest(extracted.messages);
			session.lastAssistantDigest = assistantMessageDigest(output);
			session.lastInputDigest = messageAnchorDigest(extracted.messages[extracted.messages.length - 1]);
			session.lastUsedAt = Date.now();
			const bindingResult = rememberSessionBinding(session);
			if (bindingResult !== undefined) deps.onBinding?.(session.key, bindingResult);
		}
		completed = true;
	} catch (error) {
		flushHeldNotice(state);
		closeOpenBlocks(state);
		const aborted = options?.signal?.aborted === true || isAbortError(error);
		output.stopReason = aborted ? "aborted" : "error";
		output.errorMessage = aborted ? "aborted" : classifyError(error);
		if (session !== undefined) {
			if (aborted) {
				const cancelledCleanly = await cancelTurn(session);
				if (!cancelledCleanly || session.exited) {
					closeSession(session.key, "aborted", { keepConversation: true });
				}
			} else {
				const keepConversation = output.errorMessage.includes("429 rate limit");
				if (keepConversation) {
					await cancelTurn(session);
				}
				closeSession(session.key, "turn_error", { keepConversation });
			}
		}
		stream.push({ type: "error", reason: output.stopReason, error: output });
	} finally {
		if (session !== undefined) session.turnActive = false;
		if (ephemeral && session !== undefined) {
			closeSession(session.key, completed ? "one_shot_complete" : "one_shot_failed", {
				keepConversation: false,
			});
		}
		stream.end();
	}
}

export function bridgeTools(active: readonly Tool[], discovered: readonly Tool[]): BridgeTool[] {
	const tools = new Map<string, Tool>();
	for (const tool of active) tools.set(tool.name, tool);
	for (const tool of discovered) {
		if (!tools.has(tool.name)) tools.set(tool.name, tool);
	}
	const sorted = [...tools.values()].sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	let compacted: BridgeTool[] = [];
	for (const pass of COMPACTION_PASSES) {
		compacted = sorted.map((tool) => compactBridgeTool(tool, pass));
		if (Buffer.byteLength(JSON.stringify(compacted), "utf8") <= MAX_BRIDGE_TOOLS_BYTES) {
			return compacted;
		}
	}
	return compacted;
}

function compactBridgeTool(tool: Tool, pass: CompactionPass): BridgeTool {
	const rawSchema = isPlainRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} };
	return {
		name: tool.name,
		description: truncateDescription(tool.description ?? "", pass.topDescriptionMax),
		inputSchema: compactToolSchema(rawSchema, pass, true),
	};
}

function compactToolSchema(
	schema: Record<string, unknown>,
	pass: CompactionPass,
	isRoot: boolean,
): Record<string, unknown> {
	const collapsedConst = tryCollapseConstUnion(schema, pass, isRoot);
	if (collapsedConst !== undefined) return collapsedConst;

	const out: Record<string, unknown> = {};
	let compactedRootProperties: Record<string, unknown> | undefined;
	if (isRoot && schema.type === "object" && isPlainRecord(schema.properties)) {
		const props: Record<string, unknown> = {};
		for (const [propName, propSchema] of Object.entries(schema.properties)) {
			props[propName] = compactSchemaValue(propSchema, pass);
		}
		compactedRootProperties = props;
	}

	for (const [key, value] of Object.entries(schema)) {
		if (key === "description" && typeof value === "string") {
			if (!isRoot && pass.dropNestedDescriptions) continue;
			out[key] = truncateDescription(value, isRoot ? pass.topDescriptionMax : pass.nestedDescriptionMax);
			continue;
		}
		if (key === "properties" && isPlainRecord(value)) {
			if (compactedRootProperties !== undefined) {
				out[key] = compactedRootProperties;
			} else {
				const props: Record<string, unknown> = {};
				for (const [propName, propSchema] of Object.entries(value)) {
					props[propName] = compactSchemaValue(propSchema, pass);
				}
				out[key] = props;
			}
			continue;
		}
		if (
			isRoot &&
			compactedRootProperties !== undefined &&
			(key === "anyOf" || key === "oneOf") &&
			Array.isArray(value)
		) {
			out[key] = value.map((branch) => compactRootUnionBranch(branch, compactedRootProperties, pass));
			continue;
		}
		if ((key === "$defs" || key === "definitions") && isPlainRecord(value)) {
			const defs: Record<string, unknown> = {};
			for (const [defName, defSchema] of Object.entries(value)) {
				defs[defName] = compactSchemaValue(defSchema, pass);
			}
			out[key] = defs;
			continue;
		}
		out[key] = isLiteralKeyword(key) ? value : compactSchemaValue(value, pass);
	}
	return out;
}

// Values of these keywords are literal data, not schemas: compacting them (e.g. truncating a
// `description` field inside a `const` object) would change the constraint itself.
function isLiteralKeyword(key: string): boolean {
	return key === "const" || key === "enum" || key === "default" || key === "examples";
}

function compactRootUnionBranch(
	branch: unknown,
	rootProperties: Record<string, unknown>,
	pass: CompactionPass,
): unknown {
	const compacted = compactSchemaValue(branch, pass);
	if (!isPlainRecord(compacted) || !isPlainRecord(compacted.properties)) return compacted;
	// Dropping a named property can make a branch-local rule apply to it instead.
	if (compacted.additionalProperties !== undefined && compacted.additionalProperties !== true) return compacted;
	if (Object.hasOwn(compacted, "unevaluatedProperties") || Object.hasOwn(compacted, "$id")) return compacted;

	const narrowedProps: Record<string, unknown> = {};
	for (const [propName, propSchema] of Object.entries(compacted.properties)) {
		const rootProp = rootProperties[propName];
		if (rootProp !== undefined && schemasHaveSameConstraint(propSchema, rootProp)) {
			continue;
		}
		narrowedProps[propName] = propSchema;
	}
	const out: Record<string, unknown> = { ...compacted };
	if (Object.keys(narrowedProps).length > 0) out.properties = narrowedProps;
	else delete out.properties;
	return out;
}

function schemasHaveSameConstraint(left: unknown, right: unknown): boolean {
	return JSON.stringify(stripSchemaAnnotations(left)) === JSON.stringify(stripSchemaAnnotations(right));
}

const SCHEMA_MAP_KEYWORDS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_VALUE_KEYWORDS = new Set([
	"items",
	"additionalItems",
	"prefixItems",
	"additionalProperties",
	"unevaluatedItems",
	"unevaluatedProperties",
	"propertyNames",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"anyOf",
	"oneOf",
	"allOf",
]);

// Drops `title`/`description` only where they annotate a schema. Inside `const`, `enum`, `default`,
// `examples` and property-name maps the same keys are data or names, so they are kept verbatim.
function stripSchemaAnnotations(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(stripSchemaAnnotations);
	if (!isPlainRecord(schema)) return schema;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(schema).sort()) {
		if (key === "description" || key === "title") continue;
		const value = schema[key];
		if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainRecord(value)) {
			const map: Record<string, unknown> = {};
			for (const name of Object.keys(value).sort()) map[name] = stripSchemaAnnotations(value[name]);
			out[key] = map;
		} else if (SCHEMA_VALUE_KEYWORDS.has(key)) {
			out[key] = stripSchemaAnnotations(value);
		} else {
			out[key] = canonicalData(value);
		}
	}
	return out;
}

function canonicalData(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalData);
	if (!isPlainRecord(value)) return value;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value).sort()) out[key] = canonicalData(value[key]);
	return out;
}

function compactSchemaValue(value: unknown, pass: CompactionPass): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => compactSchemaValue(item, pass));
	}
	if (isPlainRecord(value)) {
		return compactToolSchema(value, pass, false);
	}
	return value;
}

function tryCollapseConstUnion(
	schema: Record<string, unknown>,
	pass: CompactionPass,
	isRoot: boolean,
): Record<string, unknown> | undefined {
	const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
	if (branches === undefined || branches.length === 0) return undefined;
	// These keywords intersect; replacing one must not overwrite the other.
	if (Object.hasOwn(schema, "enum") || (Object.hasOwn(schema, "anyOf") && Object.hasOwn(schema, "oneOf"))) {
		return undefined;
	}
	if (
		isRoot &&
		schema.type === "object" &&
		isPlainRecord(schema.properties) &&
		Object.keys(schema.properties).length > 0
	) {
		return undefined;
	}

	const literals: Array<string | number | boolean> = [];
	let literalType: "string" | "number" | "boolean" | undefined;
	for (const branch of branches) {
		if (!isPlainRecord(branch) || !Object.hasOwn(branch, "const")) return undefined;
		for (const branchKey of Object.keys(branch)) {
			if (branchKey !== "const" && branchKey !== "type" && branchKey !== "description" && branchKey !== "title") {
				return undefined;
			}
		}
		const val = branch.const;
		if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") return undefined;
		if (typeof val === "number" && !Number.isFinite(val)) return undefined;
		const valType: "string" | "number" | "boolean" =
			typeof val === "string" ? "string" : typeof val === "number" ? "number" : "boolean";
		if (
			branch.type !== undefined &&
			branch.type !== valType &&
			!(branch.type === "integer" && Number.isInteger(val))
		) {
			return undefined;
		}
		// oneOf counts matching branches, and JSON Schema forbids duplicates in enum.
		if (literals.includes(val)) return undefined;
		if (literalType === undefined) literalType = valType;
		else if (literalType !== valType) return undefined;
		literals.push(val);
	}

	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "anyOf" || key === "oneOf") continue;
		if (key === "description" && typeof value === "string") {
			if (!isRoot && pass.dropNestedDescriptions) continue;
			out[key] = truncateDescription(value, isRoot ? pass.topDescriptionMax : pass.nestedDescriptionMax);
			continue;
		}
		out[key] = isLiteralKeyword(key) ? value : compactSchemaValue(value, pass);
	}
	if (out.type === undefined && literalType !== undefined) {
		out.type = literalType;
	}
	out.enum = literals;
	return out;
}

function truncateDescription(text: string, maxChars: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (maxChars <= 0) return "";
	if (collapsed.length <= maxChars) return collapsed;
	if (maxChars <= 3) return collapsed.slice(0, maxChars);
	return `${collapsed.slice(0, maxChars - 3)}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitBootstrapMessages(messages: readonly Message[]): [readonly Message[], readonly Message[]] {
	let lastUser = -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === "user") {
			lastUser = index;
			break;
		}
	}
	if (lastUser < 0) return [[], messages];
	let turnStart = lastUser;
	while (turnStart > 0 && messages[turnStart - 1]?.role === "user") {
		turnStart -= 1;
	}
	return [messages.slice(0, turnStart), messages.slice(turnStart)];
}

function findPendingToolResultStart(
	messages: readonly Message[],
	existing: AgySession | undefined,
	syncedCount: number,
): number | undefined {
	if (existing === undefined || (existing.queue.size === 0 && !existing.queue.hasDetached())) return undefined;
	const atSynced = messages[syncedCount];
	if (atSynced?.role === "toolResult" && existing.queue.hasCall(atSynced.toolCallId)) {
		return syncedCount;
	}
	const floor = Math.max(0, messages.length - 16);
	for (let index = messages.length - 1; index >= floor; index -= 1) {
		const message = messages[index];
		if (message?.role === "toolResult" && existing.queue.hasCall(message.toolCallId)) {
			let start = index;
			while (
				start > 0 &&
				messages[start - 1]?.role === "toolResult" &&
				existing.queue.hasCall((messages[start - 1] as ToolResultMessage).toolCallId)
			) {
				start -= 1;
			}
			return start;
		}
	}
	return undefined;
}

type ToolResolution =
	| { readonly mode: "parked" }
	| {
			readonly mode: "detached";
			readonly results: readonly ToolResultMessage[];
			readonly steering: readonly Message[];
	  };

function collectPendingToolMessages(
	session: AgySession,
	newMessages: readonly Message[],
): { readonly results: readonly ToolResultMessage[]; readonly steering: readonly Message[] } {
	const results: ToolResultMessage[] = [];
	let index = 0;
	while (index < newMessages.length) {
		const message = newMessages[index];
		if (message?.role !== "toolResult" || !session.queue.hasCall(message.toolCallId)) break;
		results.push(message);
		index += 1;
	}
	if (results.length === 0) throw new Error("Antigravity has no matching held tool calls to resolve.");
	return { results, steering: newMessages.slice(index) };
}

function resolvePendingTools(
	session: AgySession,
	newMessages: readonly Message[],
	promptOptions?: PromptRenderOptions,
): ToolResolution {
	const { results, steering } = collectPendingToolMessages(session, newMessages);

	const allDetached = results.every((r) => session.queue.isDetached(r.toolCallId));
	if (allDetached) {
		for (const result of results) session.queue.consumeDetached(result.toolCallId);
		return { mode: "detached", results, steering };
	}

	const anyDetached = results.some((r) => session.queue.isDetached(r.toolCallId));
	if (anyDetached) {
		for (const result of results) {
			if (session.queue.isDetached(result.toolCallId)) {
				session.queue.consumeDetached(result.toolCallId);
			} else {
				session.queue.resolve(result.toolCallId, bridgeResult(result, promptOptions));
			}
		}
		return { mode: "detached", results, steering };
	}

	for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
		const message = results[resultIndex];
		if (message === undefined) continue;
		const result = bridgeResult(message, promptOptions);
		if (resultIndex === results.length - 1 && steering.length > 0) {
			const steeringBlocks = renderUserTurnBlocks(steering, promptOptions);
			const first = steeringBlocks[0];
			if (first?.type === "text") {
				result.content.push({
					type: "text",
					text: `[message from the user while the tool ran]\n${first.text}`,
				});
				for (const block of steeringBlocks.slice(1)) {
					result.content.push(block);
				}
			} else {
				result.content.push({
					type: "text",
					text: "[message from the user while the tool ran]",
				});
				for (const block of steeringBlocks) {
					result.content.push(block);
				}
			}
		}
		if (!session.queue.resolve(message.toolCallId, result)) {
			throw new Error(`Antigravity tool call ${message.toolCallId} is no longer pending.`);
		}
	}
	return { mode: "parked" };
}

function bridgeResult(message: ToolResultMessage, promptOptions?: PromptRenderOptions): BridgeCallResult {
	const content: BridgeCallResult["content"] = [];
	const blocks = promptOptions?.formatToolResultContent
		? promptOptions.formatToolResultContent(message)
		: message.content;
	for (const block of blocks) {
		if (block.type === "text") {
			content.push({ type: "text", text: block.text });
		} else if (block.type === "image") {
			content.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	}
	return { content, isError: message.isError };
}

async function dispatchPrompt(
	session: AgySession,
	blocks: readonly AcpContentBlock[],
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): Promise<number> {
	if (session.conversationId === undefined) {
		throw new Error("Antigravity ACP session has no conversationId.");
	}
	const payload: { sessionId: string; prompt: AcpContentBlock[] } = {
		sessionId: session.conversationId,
		prompt: blocks.map((block) => ({ ...block })),
	};
	const replaced = await options?.onPayload?.(payload, model);
	if (options?.signal?.aborted) throw abortError(options.signal);
	const effective = replaced === undefined ? payload : normalizePromptPayload(replaced, payload.sessionId);
	return sendPrompt(session, effective.prompt, effective.sessionId);
}

function normalizePromptPayload(value: unknown, defaultSessionId: string): AcpPromptPayload {
	if (!isPlainRecord(value) || !Array.isArray(value.prompt)) {
		throw new Error("onPayload returned an invalid Antigravity ACP prompt payload.");
	}
	const sessionId =
		value.sessionId === undefined
			? defaultSessionId
			: typeof value.sessionId === "string" && value.sessionId.length > 0
				? value.sessionId
				: undefined;
	if (sessionId === undefined) {
		throw new Error("onPayload returned an invalid Antigravity ACP sessionId.");
	}
	const prompt: AcpContentBlock[] = [];
	for (const item of value.prompt) {
		if (!isPlainRecord(item) || typeof item.type !== "string") {
			throw new Error("onPayload returned an invalid Antigravity ACP content block.");
		}
		if (item.type === "text" && typeof item.text === "string") {
			prompt.push({ type: "text", text: item.text });
			continue;
		}
		if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			prompt.push({ type: "image", data: item.data, mimeType: item.mimeType });
			continue;
		}
		throw new Error("onPayload returned an unsupported Antigravity ACP content block.");
	}
	return { sessionId, prompt };
}

async function pumpTurn(
	state: StreamState,
	session: AgySession,
	expectedPromptSeq: number,
	expectedControls: ExpectedTurnControls,
	signal: AbortSignal | undefined,
	coalesceMs: number,
): Promise<void> {
	while (true) {
		if (signal?.aborted) throw abortError(signal);
		const event = session.events.shift();
		if (event !== undefined) {
			if (processSessionEvent(state, session, event, expectedPromptSeq, expectedControls) === "done") return;
			continue;
		}
		if (session.queue.hasUnclaimed()) {
			if (coalesceMs > 0) {
				await waitCoalesceWindow(coalesceMs, signal);
			}
			while (true) {
				const queued = session.events.shift();
				if (queued === undefined) break;
				if (processSessionEvent(state, session, queued, expectedPromptSeq, expectedControls) === "done") return;
			}
			if (session.queue.hasUnclaimed()) {
				emitToolCalls(state, session);
				return;
			}
			continue;
		}
		const readinessController = new AbortController();
		const readinessSignal = combinedSignal(signal, readinessController.signal);
		try {
			await Promise.race([
				session.queue.whenUnclaimed(readinessSignal),
				session.events.whenAvailable(readinessSignal),
			]);
		} finally {
			readinessController.abort();
		}
	}
}

function processSessionEvent(
	state: StreamState,
	session: AgySession,
	event: AgySessionEvent,
	expectedPromptSeq: number,
	expectedControls: ExpectedTurnControls,
): "continue" | "done" {
	if (event.type === "exit") {
		throw new Error(`agy acp exited unexpectedly (code ${event.code ?? "null"}): ${session.client.stderrTail}`);
	}
	if (event.promptSeq !== expectedPromptSeq) {
		// A stale control snapshot must never overwrite controls verified after it was emitted;
		// invalidate so the next request re-reads and re-verifies instead.
		if (event.type === "update") {
			const staleUpdate = event.notification.update;
			if (
				staleUpdate !== undefined &&
				(staleUpdate.sessionUpdate === "config_option_update" || staleUpdate.configOptions !== undefined)
			) {
				invalidateSessionControls(session);
			}
		}
		return "continue";
	}
	if (event.type === "promptError") {
		throw event.error;
	}
	if (event.type === "promptDone") {
		flushHeldNotice(state);
		closeOpenBlocks(state);
		const stopReason = event.result.stopReason;
		if (stopReason === "cancelled") {
			throw new Error("Antigravity ACP cancelled the request");
		}
		applyUsage(state, event.result.usage);
		const mappedReason = stopReason === "max_tokens" ? "length" : "stop";
		state.output.stopReason = mappedReason;
		state.stream.push({ type: "done", reason: mappedReason, message: state.output });
		return "done";
	}
	if (event.type === "update") {
		const update = event.notification.update;
		if (!update) return "continue";
		const kind = update.sessionUpdate;
		if (kind === "config_option_update" || update.configOptions !== undefined) {
			if (!Array.isArray(update.configOptions)) {
				invalidateSessionControls(session);
				throw new Error("Antigravity ACP received malformed config_option_update during turn.");
			}
			const { hasModelOption, hasThoughtOption, hasFullModelSnapshot, modelOpt, thoughtOpt } =
				applyConfigOptionUpdate(session, update.configOptions);
			const expectedThought = expectedControls.thoughtLevel ?? expectedControls.activeThoughtLevel;
			const modelDrifted = hasModelOption && modelOpt.currentValue !== expectedControls.configModelId;
			const thoughtDrifted =
				(hasThoughtOption &&
					(expectedThought !== undefined
						? thoughtOpt.currentValue !== expectedThought
						: thoughtOpt.currentValue !== undefined)) ||
				(hasFullModelSnapshot && !hasThoughtOption && expectedThought !== undefined) ||
				update.configOptions.length === 0;
			if (modelDrifted || thoughtDrifted) {
				invalidateSessionControls(session);
				throw new Error(
					`Antigravity ACP control drift during turn: expected model "${expectedControls.configModelId}"${expectedThought !== undefined ? ` / thought_level "${expectedThought}"` : ""}, server reported model "${modelOpt.currentValue ?? "missing"}"${hasThoughtOption ? ` / thought_level "${thoughtOpt.currentValue ?? "missing"}"` : ""}.`,
				);
			}
			return "continue";
		}
		if (
			kind === "agent_message_chunk" &&
			update.content?.type === "text" &&
			typeof update.content.text === "string"
		) {
			streamNoticeAware(state, "text", update.content.text);
		} else if (
			kind === "agent_thought_chunk" &&
			update.content?.type === "text" &&
			typeof update.content.text === "string"
		) {
			streamNoticeAware(state, "thinking", update.content.text);
		} else if (kind === "tool_call") {
			const status = typeof update.status === "string" ? update.status : undefined;
			if (status !== "failed" && status !== "error" && status !== "cancelled") {
				const explicitName = typeof update.name === "string" ? update.name.trim() : "";
				const title = typeof update.title === "string" ? update.title.trim() : "";
				const allowed =
					explicitName.length > 0
						? isCanonicalBridgeToolName(explicitName, BRIDGE_TOOL_PREFIX) ||
							AGY_TOOLS_WITHOUT_HOST_EFFECT.has(explicitName)
						: title.length > 0 &&
							update.kind !== "execute" &&
							(isCanonicalBridgeToolName(title, BRIDGE_TOOL_PREFIX) || AGY_TOOLS_WITHOUT_HOST_EFFECT.has(title));
				if (!allowed) {
					const label = explicitName || title || "unknown";
					closeSession(session.key, "builtin_tool_refused", { keepConversation: false });
					throw new Error(`agy ran its builtin tool ${label}; the antigravity-acp lane refuses builtin tools.`);
				}
			}
		}
	}
	return "continue";
}

function streamNoticeAware(state: StreamState, kind: "text" | "thinking", chunk: string): void {
	if (!chunk) return;
	if (state.heldNotice !== undefined && state.heldNotice.kind !== kind) {
		flushHeldNotice(state);
	}
	const text = (state.heldNotice?.text ?? "") + chunk;
	state.heldNotice = undefined;

	const exhausted = quotaRetryNotice(text);
	if (exhausted !== undefined) {
		throw new Error(`${exhausted} (429 rate limit)`);
	}

	const lineStart = text.lastIndexOf("\n") + 1;
	const tail = text.slice(lineStart);
	const visible = mayBecomeRetryNotice(tail) ? text.slice(0, lineStart) : text;
	if (visible.length < text.length) {
		state.heldNotice = { kind, text: text.slice(visible.length) };
	}
	if (visible.length > 0) {
		if (kind === "text") pushText(state, visible);
		else pushThinking(state, visible);
	}
}

function flushHeldNotice(state: StreamState): void {
	const held = state.heldNotice;
	state.heldNotice = undefined;
	if (held === undefined || held.text.length === 0) return;
	if (held.kind === "text") pushText(state, held.text);
	else pushThinking(state, held.text);
}

function quotaRetryNotice(text: string): string | undefined {
	const detail = RETRY_NOTICE.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

function mayBecomeRetryNotice(line: string): boolean {
	if (line.length === 0) return false;
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

function emitToolCalls(state: StreamState, session: AgySession): void {
	flushHeldNotice(state);
	let call = session.queue.takeUnclaimed();
	while (call !== undefined) {
		emitToolCall(state, call);
		call = session.queue.takeUnclaimed();
	}
	armHoldTimer(session);
	finishWithTools(state);
}

function emitToolCall(
	state: StreamState,
	call: { readonly toolCallId: string; readonly name: string; readonly args: Record<string, unknown> },
): void {
	closeOpenBlocks(state);
	const block: ToolCall = {
		type: "toolCall",
		id: call.toolCallId,
		name: call.name,
		arguments: call.args as JsonObject,
	};
	const contentIndex = state.output.content.length;
	state.output.content.push(block);
	state.stream.push({ type: "toolcall_start", contentIndex, partial: state.output });
	state.stream.push({
		type: "toolcall_delta",
		contentIndex,
		delta: JSON.stringify(call.args),
		partial: state.output,
	});
	state.stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: state.output });
}

function finishWithTools(state: StreamState): void {
	closeOpenBlocks(state);
	applyUsage(state, undefined);
	state.output.stopReason = "toolUse";
	state.stream.push({ type: "done", reason: "toolUse", message: state.output });
}

function pushText(state: StreamState, delta: string): void {
	if (!delta) return;
	closeThinking(state);
	if (state.openTextIndex === undefined) {
		state.openTextIndex = state.output.content.length;
		state.output.content.push({ type: "text", text: "" });
		state.stream.push({
			type: "text_start",
			contentIndex: state.openTextIndex,
			partial: state.output,
		});
	}
	const block = state.output.content[state.openTextIndex];
	if (block?.type !== "text") throw new Error("Antigravity text stream lost its open block.");
	block.text += delta;
	state.stream.push({
		type: "text_delta",
		contentIndex: state.openTextIndex,
		delta,
		partial: state.output,
	});
}

function pushThinking(state: StreamState, delta: string): void {
	if (!delta) return;
	closeText(state);
	if (state.openThinkingIndex === undefined) {
		state.openThinkingIndex = state.output.content.length;
		state.output.content.push({ type: "thinking", thinking: "" });
		state.stream.push({
			type: "thinking_start",
			contentIndex: state.openThinkingIndex,
			partial: state.output,
		});
	}
	const block = state.output.content[state.openThinkingIndex];
	if (block?.type !== "thinking") throw new Error("Antigravity thinking stream lost its open block.");
	block.thinking += delta;
	state.stream.push({
		type: "thinking_delta",
		contentIndex: state.openThinkingIndex,
		delta,
		partial: state.output,
	});
}

function closeText(state: StreamState): void {
	if (state.openTextIndex === undefined) return;
	const contentIndex = state.openTextIndex;
	const block = state.output.content[contentIndex];
	state.openTextIndex = undefined;
	if (block?.type !== "text") return;
	state.stream.push({
		type: "text_end",
		contentIndex,
		content: block.text,
		partial: state.output,
	});
}

function closeThinking(state: StreamState): void {
	if (state.openThinkingIndex === undefined) return;
	const contentIndex = state.openThinkingIndex;
	const block = state.output.content[contentIndex];
	state.openThinkingIndex = undefined;
	if (block?.type !== "thinking") return;
	state.stream.push({
		type: "thinking_end",
		contentIndex,
		content: block.thinking,
		partial: state.output,
	});
}

function closeOpenBlocks(state: StreamState): void {
	closeThinking(state);
	closeText(state);
}

function applyUsage(state: StreamState, usage: AcpPromptUsage | undefined): void {
	state.output.usage.input = usage?.inputTokens ?? 0;
	state.output.usage.output = usage?.outputTokens ?? 0;
	state.output.usage.cacheRead = usage?.cachedReadTokens ?? 0;
	state.output.usage.cacheWrite = usage?.cachedWriteTokens ?? 0;
	if (usage?.thoughtTokens != null) {
		state.output.usage.reasoning = usage.thoughtTokens;
	}
	state.output.usage.totalTokens =
		state.output.usage.input +
		state.output.usage.output +
		state.output.usage.cacheRead +
		state.output.usage.cacheWrite;
	state.output.usage.cost = piAi.calculateCost(state.model, state.output.usage);
}

function emptyOutput(
	model: Model<Api>,
	responseModel: string,
	providerThinkingLevel: string | undefined,
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		responseModel,
		...(providerThinkingLevel !== undefined ? { providerThinkingLevel } : {}),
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

export function classifyError(error: unknown): string {
	if (error instanceof AcpRpcError && error.code === -32000) {
		return AUTH_GUIDANCE;
	}
	const detail = error instanceof Error ? error.message : String(error);
	if (/\b(?:not logged in|unauthenticated|authentication required|sign[\s-]?in)\b/i.test(detail)) {
		return AUTH_GUIDANCE;
	}
	if (
		/\bRESOURCE_EXHAUSTED\b|\bquota\b|\brate[\s-]?limit(?:ed|ing|s)?\b|(?:(?:http(?:\/[\d.]+)?|status|code|error)[\s:=/-]*429\b|\b429\s+(?:too\s+many\s+requests|rate[\s-]?limit|resource[\s_-]?exhausted)\b|\(429\s+rate\s+limit\))/i.test(
			detail,
		)
	) {
		return detail.includes("(429 rate limit)") ? detail : `${detail} (429 rate limit)`;
	}
	return detail;
}

function combinedSignal(primary: AbortSignal | undefined, local: AbortSignal): AbortSignal {
	return primary === undefined ? local : AbortSignal.any([primary, local]);
}

function isAbortError(error: unknown): boolean {
	return error instanceof DOMException && error.name === "AbortError";
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}

function waitCoalesceWindow(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) {
		return new Promise<void>((resolve) => {
			setTimeout(resolve, ms);
		});
	}
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
