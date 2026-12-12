import { isBrowserEngine } from "../../core/browser-engine.ts";
import { clientMessageIdentitySchema } from "../../core/client-message-identity.ts";
import { isTelemetryConsent } from "../../core/telemetry-consent.ts";
import { MAX_TOOL_BARRIER_ID_LENGTH, toolBarrierSpecError } from "../../core/tool-barrier.ts";
import { admitExternalMessageFieldError } from "./admit-external-message-wire.ts";
import { HOST_MINTED_ID_PREFIX } from "./client-admission-record.ts";
import { validatePauseCommand } from "./pause-command-validation.ts";

export const MAX_RPC_MESSAGE_CHARACTERS = 1_000_000;

/**
 * Bounds on `open_session.context`. The host stores the blob per session and republishes
 * it on `list_sessions { include_workers: true }`, so it is bounded at the boundary: an
 * unbounded label map would be per-session memory and per-listing bytes a client controls.
 */
export const SESSION_CONTEXT_LIMITS = {
	keys: 32,
	valueBytes: 16 * 1024,
	totalBytes: 32 * 1024,
} as const;

const SESSION_CONTEXT_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

interface RpcMessageInput {
	type?: unknown;
	message?: unknown;
}

function validContent(content: unknown): boolean {
	if (typeof content === "string") return true;
	return (
		Array.isArray(content) &&
		content.every((item) => {
			if (typeof item !== "object" || item === null) return false;
			const value = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
			return value.type === "text"
				? typeof value.text === "string"
				: value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string";
		})
	);
}

function validBaseEntry(entry: Record<string, unknown>): boolean {
	return (
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string") &&
		typeof entry.timestamp === "string"
	);
}

function validSessionEntry(entry: unknown): boolean {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
	const value = entry as Record<string, unknown>;
	if (!validBaseEntry(value)) return false;
	switch (value.type) {
		case "message": {
			const message = value.message;
			if (typeof message !== "object" || message === null) return false;
			const item = message as { role?: unknown; content?: unknown };
			return ["user", "assistant", "tool"].includes(item.role as string) && validContent(item.content);
		}
		case "thinking_level_change":
			return typeof value.thinkingLevel === "string";
		case "model_change":
			return typeof value.provider === "string" && typeof value.modelId === "string";
		case "model_change_rejected":
			return (
				typeof value.provider === "string" && typeof value.modelId === "string" && typeof value.detail === "string"
			);
		case "compaction":
			return (
				typeof value.summary === "string" &&
				typeof value.firstKeptEntryId === "string" &&
				typeof value.tokensBefore === "number"
			);
		case "branch_summary":
			return typeof value.fromId === "string" && typeof value.summary === "string";
		case "custom":
			return typeof value.customType === "string";
		case "custom_message":
			return (
				typeof value.customType === "string" && validContent(value.content) && typeof value.display === "boolean"
			);
		case "label":
			return typeof value.targetId === "string" && (value.label === undefined || typeof value.label === "string");
		case "session_info":
			return value.name === undefined || typeof value.name === "string";
		default:
			return false;
	}
}

export function rpcCommandPayloadError(command: unknown): string | undefined {
	if (rpcCommandShapeError(command)) return undefined;
	const value = command as Record<string, unknown>;
	if (
		(value.type === "prompt" || value.type === "steer" || value.type === "follow_up") &&
		!clientMessageIdentitySchema.safeParse(value).success
	) {
		return "clientMessageId and clientTurnId must be non-empty strings of at most 256 characters.";
	}
	// The host mints ids under this prefix and never echoes them back, so a client id must not borrow it (senpi#8533).
	if (
		(value.type === "prompt" || value.type === "steer" || value.type === "follow_up") &&
		typeof value.clientMessageId === "string" &&
		value.clientMessageId.startsWith(HOST_MINTED_ID_PREFIX)
	) {
		return `clientMessageId must not start with "${HOST_MINTED_ID_PREFIX}", which is reserved for host-minted ids.`;
	}
	if (
		(value.type === "prompt" || value.type === "steer" || value.type === "follow_up") &&
		value.expectedTurnId !== undefined
	) {
		if (
			!(
				typeof value.expectedTurnId === "string" &&
				value.expectedTurnId.length > 0 &&
				value.expectedTurnId.length <= 256
			)
		)
			return "expectedTurnId must be a non-empty string of at most 256 characters; read it from get_state.currentTurnId.";
		if (value.type === "prompt" && value.streamingBehavior === undefined)
			return 'expectedTurnId on a prompt needs streamingBehavior "steer" or "followUp".';
	}
	if (value.type === "prompt" && value.toolBarrier !== undefined) {
		const barrierError = toolBarrierSpecError(value.toolBarrier);
		if (barrierError !== undefined) return barrierError;
	}
	if (
		value.type === "release_tool_barrier" &&
		!(
			typeof value.barrierId === "string" &&
			value.barrierId.length > 0 &&
			value.barrierId.length <= MAX_TOOL_BARRIER_ID_LENGTH
		)
	) {
		return `barrierId must be a non-empty string of at most ${MAX_TOOL_BARRIER_ID_LENGTH} characters.`;
	}
	if (
		(value.type === "dequeue_message" || value.type === "edit_queued_message") &&
		!(typeof value.queuedId === "string" && value.queuedId.length > 0 && value.queuedId.length <= 256)
	) {
		return "queuedId must be a non-empty string of at most 256 characters; read it from get_state or queue_update.";
	}
	if (
		value.type === "edit_queued_message" &&
		!(typeof value.text === "string" && value.text.length > 0 && value.text.length <= MAX_RPC_MESSAGE_CHARACTERS)
	) {
		return `text must be a non-empty string of at most ${MAX_RPC_MESSAGE_CHARACTERS} characters; dequeue_message removes an input.`;
	}
	if (
		(value.type === "dequeue_message" || value.type === "edit_queued_message") &&
		value.expectedRevision !== undefined &&
		!(Number.isSafeInteger(value.expectedRevision) && (value.expectedRevision as number) >= 1)
	) {
		return "expectedRevision must be a whole number of at least 1; read it from the input's revision in get_state or queue_update.";
	}
	if (
		value.type === "resolve_path" &&
		!(typeof value.path === "string" && value.path.trim().length > 0 && value.path.length <= 4096)
	) {
		return "path must be a non-empty string of at most 4096 characters.";
	}
	if (
		value.type === "set_client_info" &&
		value.client_id !== undefined &&
		!(typeof value.client_id === "string" && value.client_id.length >= 1 && value.client_id.length <= 256)
	) {
		return "client_id must be a string of 1 to 256 characters.";
	}
	if (value.type === "unload_session") {
		if (value.children !== undefined && value.children !== "refuse" && value.children !== "detach")
			return 'children must be "refuse" or "detach".';
		if (value.deliveries !== undefined && value.deliveries !== "refuse")
			return 'deliveries must be "refuse"; omit it to hand unwritten deliveries back on an interrupt.';
		for (const flag of ["interrupt", "clearQueue", "force", "graceful", "dryRun"] as const)
			if (value[flag] !== undefined && typeof value[flag] !== "boolean") return `${flag} must be a boolean.`;
		if (value.waitMs !== undefined && !(Number.isSafeInteger(value.waitMs) && Number(value.waitMs) > 0))
			return "waitMs must be a positive integer of milliseconds.";
		if (value.graceful === true && value.interrupt === true)
			return "graceful and interrupt exclude each other: a graceful close never interrupts the turn.";
	}
	if (
		(value.type === "steer" || value.type === "follow_up") &&
		value.enqueueOrder !== undefined &&
		!(typeof value.enqueueOrder === "number" && Number.isFinite(value.enqueueOrder))
	) {
		return "enqueueOrder must be a finite number.";
	}
	if (
		(value.type === "steer" || value.type === "follow_up") &&
		value.whenIdle !== undefined &&
		value.whenIdle !== "queue" &&
		value.whenIdle !== "start"
	) {
		return 'whenIdle must be "queue" or "start"; omit it to queue on an idle session.';
	}
	if (
		(value.type === "abort" ||
			value.type === "set_model" ||
			value.type === "set_thinking_level" ||
			value.type === "get_effect_status") &&
		(value.effectId !== undefined || value.type === "get_effect_status") &&
		!(typeof value.effectId === "string" && value.effectId.length > 0 && value.effectId.length <= 256)
	) {
		return "effectId must be a non-empty string of at most 256 characters.";
	}
	const fieldError = validatePauseCommand(value) ?? admitExternalMessageFieldError(value, MAX_RPC_MESSAGE_CHARACTERS);
	if (fieldError !== undefined) return fieldError;
	if (value.type === "get_pending_inputs" && value.knownClientMessageIds !== undefined) {
		const ids: unknown = value.knownClientMessageIds;
		if (
			!Array.isArray(ids) ||
			ids.length > 64 ||
			!ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256)
		) {
			return "knownClientMessageIds must be an array of at most 64 non-empty strings of at most 256 characters.";
		}
	}
	if (value.type === "get_effect_status" && value.sessionPath !== undefined && typeof value.sessionPath !== "string") {
		return "sessionPath must be a string.";
	}
	if (value.type === "append_user_message" && !validContent(value.content)) {
		return "append_user_message content must be a string or text/image content array.";
	}
	if (value.type === "append_session_entry" && !validSessionEntry(value.entry)) {
		return "append_session_entry entry is malformed.";
	}
	if (
		(value.type === "prompt" || value.type === "steer" || value.type === "follow_up") &&
		typeof value.message !== "string"
	) {
		return "message must be a string.";
	}
	return undefined;
}

/**
 * Detail for an `open_session.context` the host refuses, or undefined when the value is
 * absent or a valid context. The caller answers with `invalid_session_context: <detail>`;
 * the detail names the cap that was broken so a client can fix the payload without guessing.
 */
export function sessionContextError(context: unknown): string | undefined {
	if (context === undefined) return undefined;
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		return "context must be an object of string values.";
	}
	const entries = Object.entries(context as Record<string, unknown>);
	if (entries.length > SESSION_CONTEXT_LIMITS.keys) {
		return `context has ${entries.length} keys, at most ${SESSION_CONTEXT_LIMITS.keys} are accepted.`;
	}
	for (const [key, value] of entries) {
		if (!SESSION_CONTEXT_KEY_PATTERN.test(key)) {
			return `context key "${key}" must match ${SESSION_CONTEXT_KEY_PATTERN.source}.`;
		}
		if (typeof value !== "string") return `context value for key "${key}" must be a string.`;
		const valueBytes = Buffer.byteLength(value);
		if (valueBytes > SESSION_CONTEXT_LIMITS.valueBytes) {
			return `context value for key "${key}" is ${valueBytes} bytes, at most ${SESSION_CONTEXT_LIMITS.valueBytes} bytes are accepted.`;
		}
	}
	const totalBytes = Buffer.byteLength(JSON.stringify(context));
	if (totalBytes > SESSION_CONTEXT_LIMITS.totalBytes) {
		return `context is ${totalBytes} bytes of JSON, at most ${SESSION_CONTEXT_LIMITS.totalBytes} bytes are accepted.`;
	}
	return undefined;
}

/**
 * Detail for an `open_session.kind` the host refuses, or undefined when the value is absent
 * or a known kind. An unknown kind is never treated as `interactive`: a typo would publish
 * machine-driven work to every client that lists sessions.
 */
export function sessionKindError(kind: unknown): string | undefined {
	if (kind === undefined || kind === "interactive" || kind === "worker") return undefined;
	return `kind must be "interactive" or "worker".`;
}

/**
 * Detail for an `open_session.auto_title` the host refuses, or undefined when the
 * value is absent or a boolean. Absent keeps the host-wide default; a non-boolean
 * cannot be coerced without collapsing `true` / `false` / omitted into one state.
 */
export function sessionAutoTitleError(value: unknown): string | undefined {
	if (value === undefined || typeof value === "boolean") return undefined;
	return "auto_title must be a boolean.";
}

/**
 * Detail for an `open_session.promptSurface` the host refuses, or undefined when the value is
 * absent or a known surface. An unknown value is never read as `terminal`: a client that asked
 * for the app or chat prompt must not silently get the routing line.
 */
export function sessionPromptSurfaceError(value: unknown): string | undefined {
	if (value === undefined || value === "terminal" || value === "app" || value === "chat") return undefined;
	return `promptSurface must be "terminal", "app" or "chat".`;
}

/**
 * Detail for an `open_session.browserEngine` the host refuses, or undefined when the value is absent
 * or a known engine. An unknown value is never read as `none`: a client that asked for the user's
 * own browser must not silently run without one.
 */
export function sessionBrowserEngineError(value: unknown): string | undefined {
	if (value === undefined || isBrowserEngine(value)) return undefined;
	return `browserEngine must be "connected", "builtin" or "none".`;
}

/** Detail for a bare telemetry answer (`set_telemetry_consent.consent`) the host refuses. */
export function sessionTelemetryConsentError(value: unknown): string | undefined {
	if (isTelemetryConsent(value)) return undefined;
	return `consent must be "granted", "declined" or "unanswered".`;
}

/** Detail for a telemetry answer (`open_session.telemetry`, `attach_session.telemetry`) the host refuses. */
export function sessionTelemetryError(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value === "object" &&
		value !== null &&
		Object.keys(value).length === 1 &&
		isTelemetryConsent((value as { consent?: unknown }).consent)
	)
		return undefined;
	return `telemetry must be { consent: "granted" | "declined" | "unanswered" }.`;
}

const MAX_RETRY_FALLBACK_CHAINS = 32;
const MAX_RETRY_FALLBACK_ENTRIES = 32;
const MAX_RETRY_FALLBACK_SELECTOR_LENGTH = 512;

/**
 * Detail for an `open_session.retryFallback` the host refuses, or undefined when it is absent or well
 * formed: `{ modelFallback: boolean, fallbackChains: Record<string, string[]> }`, at most 32 chains of at
 * most 32 non-empty selectors. A malformed profile is refused rather than ignored, so a caller that asked
 * for a chain never runs without one unknowingly.
 */
export function sessionRetryFallbackError(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	const shape =
		"retryFallback must be { modelFallback: boolean, fallbackChains: Record<string, string[]>, modelConfigFallback?: boolean }.";
	if (typeof value !== "object" || value === null || Array.isArray(value)) return shape;
	const record = value as Record<string, unknown>;
	if (typeof record.modelFallback !== "boolean") return shape;
	if (record.modelConfigFallback !== undefined && typeof record.modelConfigFallback !== "boolean") return shape;
	const chains = record.fallbackChains;
	if (typeof chains !== "object" || chains === null || Array.isArray(chains)) return shape;
	const entries = Object.entries(chains as Record<string, unknown>);
	if (entries.length > MAX_RETRY_FALLBACK_CHAINS)
		return `retryFallback allows at most ${MAX_RETRY_FALLBACK_CHAINS} chains.`;
	for (const [key, selectors] of entries) {
		if (!isSelector(key)) return shape;
		if (!Array.isArray(selectors) || !selectors.every(isSelector)) return shape;
		if (selectors.length > MAX_RETRY_FALLBACK_ENTRIES)
			return `retryFallback allows at most ${MAX_RETRY_FALLBACK_ENTRIES} entries per chain.`;
	}
	return undefined;
}

function isSelector(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_RETRY_FALLBACK_SELECTOR_LENGTH;
}

export function rpcCommandShapeError(command: unknown): string | undefined {
	if (typeof command !== "object" || command === null || Array.isArray(command)) {
		return "RPC command must be a JSON object.";
	}
	return undefined;
}

export function rpcMessageLengthError(command: unknown): string | undefined {
	if (rpcCommandShapeError(command)) return undefined;
	const input = command as RpcMessageInput;
	if (input.type !== "prompt" && input.type !== "steer" && input.type !== "follow_up") {
		return undefined;
	}
	if (typeof input.message !== "string" || input.message.length <= MAX_RPC_MESSAGE_CHARACTERS) {
		return undefined;
	}
	return `RPC ${input.type} message exceeds ${MAX_RPC_MESSAGE_CHARACTERS} characters.`;
}
