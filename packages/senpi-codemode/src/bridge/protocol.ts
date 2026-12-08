import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { kernelToolHostToKernelSchemas, kernelToolKernelToHostSchemas } from "./kernel-tools-protocol.ts";
import {
	kernelMemoryQueryHostToKernelSchemas,
	kernelMemoryQueryKernelToHostSchemas,
	kernelMemoryReportSchema,
	kernelMemoryThresholdsSchema,
} from "./memory-protocol.ts";
import { describeBridgeValidationError } from "./protocol-validation.ts";

export const BRIDGE_FRAME_MAX_BYTES = 10 * 1024 * 1024;

const bridgeErrorSchema = Type.Object({
	name: Type.Optional(Type.String()),
	message: Type.String(),
	stack: Type.Optional(Type.String()),
	code: Type.Optional(Type.String()),
	permissionRule: Type.Optional(
		Type.Object({
			permission: Type.String(),
			pattern: Type.String(),
			layer: Type.String(),
		}),
	),
});

const statusEventSchema = Type.Object({ op: Type.String() }, { additionalProperties: true });

const connectionConfigSchema = Type.Object({
	port: Type.Integer({ minimum: 1, maximum: 65_535 }),
	token: Type.String({ minLength: 1 }),
	localRoots: Type.Optional(Type.Record(Type.String(), Type.String())),
	artifactsDir: Type.Optional(Type.String()),
	parallelPoolWidth: Type.Optional(Type.Integer({ minimum: 1 })),
});

const hostToKernelMessageSchema = Type.Union([
	Type.Object({
		type: Type.Literal("init"),
		sessionId: Type.String({ minLength: 1 }),
		connection: connectionConfigSchema,
		sessionEnv: Type.Optional(Type.Record(Type.String(), Type.String())),
		/** Worker-thread JS kernels: host names the worker's env copy drops, and values it sets (senpi#5635). */
		removedEnv: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		inheritedSet: Type.Optional(Type.Record(Type.String(), Type.String())),
		kernelGeneration: Type.Optional(Type.Integer({ minimum: 1 })),
		hostToolNames: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		foreignLanguageNames: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		memory: Type.Optional(kernelMemoryThresholdsSchema),
		/** JS kernels: the kill guard's judge module (imported by URL in the worker) and the agent host's pid (senpi#5349). */
		killGuard: Type.Optional(
			Type.Object({ moduleUrl: Type.String({ minLength: 1 }), agentPid: Type.Integer({ minimum: 1 }) }),
		),
	}),
	Type.Object({
		type: Type.Literal("run"),
		cellId: Type.String({ minLength: 1 }),
		code: Type.String(),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
		/** Python only: the published environment revision to import from, applied before the cell runs; empty removes the previous one. */
		envRoot: Type.Optional(Type.String()),
		/** The file a `%load` cell runs; the runner compiles under its name and imports beside it. */
		sourceFile: Type.Optional(Type.String({ minLength: 1 })),
		/** The run's bridge secret; the kernel attaches it to the cell's `/call` requests (see `EvalKernelRunInput`). */
		bridgeCellToken: Type.Optional(Type.String({ minLength: 1 })),
		/** Python only: active tool globals to install before the cell and deactivated ones to remove. */
		preludes: Type.Optional(
			Type.Object({
				install: Type.Array(
					Type.Object({ exports: Type.Array(Type.String({ minLength: 1 })), python: Type.String() }),
				),
				remove: Type.Array(Type.String({ minLength: 1 })),
			}),
		),
	}),
	Type.Object({
		type: Type.Literal("tool-reply"),
		callId: Type.String({ minLength: 1 }),
		ok: Type.Literal(true),
		value: Type.Unknown(),
	}),
	Type.Object({
		type: Type.Literal("tool-reply"),
		callId: Type.String({ minLength: 1 }),
		ok: Type.Literal(false),
		error: bridgeErrorSchema,
	}),
	Type.Object({
		type: Type.Literal("interrupt"),
		reason: Type.Optional(Type.String()),
	}),
	Type.Object({
		type: Type.Literal("close"),
	}),
	/**
	 * JS only, sent only with no cell running or queued: the kernel stops holding its event loop open for the host. With
	 * nothing else alive in it the runtime ends the kernel; otherwise the kernel answers `retire-declined` and stays.
	 */
	Type.Object({
		type: Type.Literal("retire-offer"),
	}),
	/** JS only: the kernel's private port to the main-thread Bun.WebView service, sent in the transfer list. */
	Type.Object({
		type: Type.Literal("webview-port"),
		requestId: Type.String({ minLength: 1 }),
		ok: Type.Literal(true),
		port: Type.Unknown(),
	}),
	Type.Object({
		type: Type.Literal("webview-port"),
		requestId: Type.String({ minLength: 1 }),
		ok: Type.Literal(false),
		error: bridgeErrorSchema,
	}),
	...kernelToolHostToKernelSchemas,
	...kernelMemoryQueryHostToKernelSchemas,
]);

/**
 * Host-set: what a kernel death did to this cell's state. `lost`: the interpreter died while it ran;
 * `restarted`: it ran on a kernel replaced after a death; `not-run`: it was failed without running.
 */
const kernelStateSchema = Type.Union([Type.Literal("lost"), Type.Literal("restarted"), Type.Literal("not-run")]);

/** Kernel results: the user globals defined after the cell, so a notice can name what a lost kernel took with it. */
const resultGlobalsSchema = {
	globalCount: Type.Optional(Type.Integer({ minimum: 0 })),
	globalNames: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 64 })),
};

const kernelToHostMessageSchema = Type.Union([
	Type.Object({ type: Type.Literal("ready"), memoryGlobals: Type.Optional(Type.Boolean()) }),
	Type.Object({ type: Type.Literal("init-failed"), error: bridgeErrorSchema }),
	Type.Object({
		type: Type.Literal("text"),
		stream: Type.Union([Type.Literal("stdout"), Type.Literal("stderr")]),
		data: Type.String(),
	}),
	Type.Object({
		type: Type.Literal("display"),
		mimeType: Type.String({ minLength: 1 }),
		dataBase64: Type.String(),
	}),
	Type.Object({
		type: Type.Literal("tool-call"),
		callId: Type.String({ minLength: 1 }),
		toolName: Type.String({ minLength: 1 }),
		args: Type.Unknown(),
	}),
	Type.Object({ type: Type.Literal("log"), message: Type.String() }),
	Type.Object({ type: Type.Literal("phase"), title: Type.String() }),
	Type.Object({ type: Type.Literal("status"), event: statusEventSchema }),
	Type.Object({
		type: Type.Literal("result"),
		cellId: Type.String({ minLength: 1 }),
		ok: Type.Literal(true),
		valueRepr: Type.Optional(Type.String()),
		durationMs: Type.Integer({ minimum: 0 }),
		memory: Type.Optional(kernelMemoryReportSchema),
		...resultGlobalsSchema,
		/** Host-set: the bracketed notice that this cell ran on a kernel restarted after its interpreter died. */
		notice: Type.Optional(Type.String()),
		kernelState: Type.Optional(kernelStateSchema),
		/** Host-set: up to 50 user global names lost when the previous kernel ended. */
		lostGlobals: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })),
	}),
	Type.Object({
		type: Type.Literal("result"),
		cellId: Type.String({ minLength: 1 }),
		ok: Type.Literal(false),
		error: bridgeErrorSchema,
		durationMs: Type.Integer({ minimum: 0 }),
		memory: Type.Optional(kernelMemoryReportSchema),
		...resultGlobalsSchema,
		notice: Type.Optional(Type.String()),
		kernelState: Type.Optional(kernelStateSchema),
		lostGlobals: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })),
	}),
	Type.Object({ type: Type.Literal("closed") }),
	/** JS/Python: the answer to `retire-offer` when globals or live work remain in the kernel; it stays, state intact. */
	Type.Object({ type: Type.Literal("retire-declined") }),
	Type.Object({ type: Type.Literal("webview-connect"), requestId: Type.String({ minLength: 1 }) }),
	...kernelToolKernelToHostSchemas,
	...kernelMemoryQueryKernelToHostSchemas,
]);

const bridgeMessageSchema = Type.Union([hostToKernelMessageSchema, kernelToHostMessageSchema]);

export type EvalStatusEvent = { op: string } & Record<string, unknown>;
export type BridgeError = Static<typeof bridgeErrorSchema>;
export type BridgeConnectionConfig = Static<typeof connectionConfigSchema>;
export type HostToKernelMessage = Static<typeof hostToKernelMessageSchema>;
type KernelToHostMessageSchema = Static<typeof kernelToHostMessageSchema>;
type BridgeMessageSchema = Static<typeof bridgeMessageSchema>;
export type KernelToHostMessage =
	| Exclude<KernelToHostMessageSchema, { type: "status" }>
	| { type: "status"; event: EvalStatusEvent };
export type BridgeMessage =
	| Exclude<BridgeMessageSchema, { type: "status" }>
	| { type: "status"; event: EvalStatusEvent };

export type BridgeDecodeErrorCode =
	| "empty_frame"
	| "frame_too_large"
	| "multiple_frames"
	| "malformed_json"
	| "invalid_message";

export interface BridgeDecodeError {
	code: BridgeDecodeErrorCode;
	message: string;
}

export type BridgeDecodeResult<T> = { ok: true; value: T } | { ok: false; error: BridgeDecodeError };
export type BridgeMessageDecodeResult = { ok: true; message: BridgeMessage } | { ok: false; error: BridgeDecodeError };

export type BridgeActivityReply =
	| { state: "active"; sessionId: string }
	| { state: "inactive"; sessionId?: string }
	| { state: "blocked"; reason: string }
	| { state: "error"; error: BridgeError };

export type BridgeTokenVerifyResult = { ok: true } | { ok: false; error: { code: "token_mismatch"; message: string } };

export interface BridgeFrameOptions {
	maxBytes?: number;
}

export function generateCorrelationId(): string {
	return randomUUID();
}

export function generateBridgeToken(byteLength = 32): string {
	return randomBytes(byteLength).toString("base64url");
}

export function verifyBridgeToken(expected: string, received: string): BridgeTokenVerifyResult {
	const expectedHash = tokenHash(expected);
	const receivedHash = tokenHash(received);
	if (timingSafeEqual(expectedHash, receivedHash)) return { ok: true };
	return { ok: false, error: { code: "token_mismatch", message: "Bridge bearer token did not match" } };
}

export function encodeBridgeFrame(message: BridgeMessage): string {
	return `${JSON.stringify(message)}\n`;
}

export function parseBridgeJsonLine(line: string, options: BridgeFrameOptions = {}): BridgeDecodeResult<unknown> {
	const maxBytes = options.maxBytes ?? BRIDGE_FRAME_MAX_BYTES;
	const byteLength = Buffer.byteLength(line, "utf8");
	if (byteLength > maxBytes) {
		return { ok: false, error: { code: "frame_too_large", message: `Bridge frame exceeds ${maxBytes} bytes` } };
	}
	const trimmedLine = line.endsWith("\n") ? line.slice(0, -1) : line;
	if (trimmedLine.length === 0) {
		return { ok: false, error: { code: "empty_frame", message: "Bridge frame was empty" } };
	}
	if (trimmedLine.includes("\n")) {
		return {
			ok: false,
			error: { code: "multiple_frames", message: "Bridge frame contained more than one LF record" },
		};
	}
	try {
		return { ok: true, value: JSON.parse(trimmedLine) };
	} catch (error) {
		const message = error instanceof Error ? error.message : "Invalid JSON bridge frame";
		return { ok: false, error: { code: "malformed_json", message } };
	}
}

export function decodeBridgeFrame(line: string, options: BridgeFrameOptions = {}): BridgeMessageDecodeResult {
	const parsed = parseBridgeJsonLine(line, options);
	if (!parsed.ok) return parsed;
	return validateBridgeMessage(parsed.value);
}

/** Checks an already-parsed frame against the bridge schema (for transports that transform values before checking). */
export function validateBridgeMessage(value: unknown): BridgeMessageDecodeResult {
	if (Value.Check(bridgeMessageSchema, value)) {
		return { ok: true, message: value };
	}
	const message = describeBridgeValidationError(bridgeMessageSchema, value);
	return { ok: false, error: { code: "invalid_message", message } };
}

export function isKernelToHostMessage(message: BridgeMessage): message is KernelToHostMessage {
	return Value.Check(kernelToHostMessageSchema, message);
}

function tokenHash(token: string): Buffer {
	return createHash("sha256").update(token, "utf8").digest();
}
