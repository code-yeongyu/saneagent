import type { JsonValue } from "@earendil-works/pi-ai";
import {
	DeviceFileError,
	type DeviceFileOp,
	type DeviceFiles,
	type DeviceFileStat,
	type DeviceRunTermination,
	type DeviceRunTerminationKind,
	decodeBase64,
	encodeBase64,
	FILE_CHANNEL,
	FILE_CHANNEL_MAX_BYTES,
	fileOutcomeOf,
	RUN_CHANNEL,
} from "./device-files.ts";
import type { HandLink, HandReply } from "./remote-link.ts";
import type { ExecutionScope } from "./tool-host.ts";

/** How long an operation waits for the hand's `hello` before answering `unsupported` (C1). */
export const HELLO_WAIT_MS = 5000;

const GRANT_REFUSALS = new Set(["grant_missing", "grant_expired", "workspace_unknown", "capability_missing"]);

function refusalError(reason: string): DeviceFileError {
	if (GRANT_REFUSALS.has(reason)) return new DeviceFileError("refused_by_grant", reason);
	if (reason === "epoch_fenced") return new DeviceFileError("refused_by_policy", reason);
	if (reason === "hand_closed" || reason.startsWith("scope_unavailable"))
		return new DeviceFileError("hand_unreachable", reason);
	return new DeviceFileError("protocol", reason);
}

function valueOf(reply: HandReply): JsonValue {
	switch (reply.kind) {
		case "settled": {
			// A file operation's outcome is taken here, by its caller: nothing else holds it.
			reply.ack();
			const outcome = fileOutcomeOf(reply.result.details);
			if (outcome === undefined) throw new DeviceFileError("protocol", "the hand sent no file outcome");
			if (!outcome.ok) throw new DeviceFileError(outcome.code, outcome.message);
			return outcome.value;
		}
		case "terminal": {
			reply.ack();
			const { reason, uncertain } = reply.terminal;
			throw new DeviceFileError("interrupted", `the operation ended without an outcome (${reason})`, {
				reason,
				uncertain,
			});
		}
		case "refused":
			throw refusalError(reply.reason);
		case "aborted":
			throw new DeviceFileError("aborted", "the operation was aborted");
		case "unreachable":
			throw new DeviceFileError("hand_unreachable", reply.reason);
		case "closed":
			// A sent operation may have run on the hand before it was lost: uncertain, like a hand restart, never retried
			// as if it had not happened. One never sent had no effect, so the hand is simply unreachable.
			if (reply.sent)
				throw new DeviceFileError(
					"interrupted",
					"the hand link closed before the operation settled (hand_restarted)",
					{
						reason: "hand_restarted",
						uncertain: true,
					},
				);
			throw new DeviceFileError("hand_unreachable", "the hand link was closed");
		case "epoch_refused":
			throw new DeviceFileError("refused_by_policy", `epoch: ${reply.reason}`);
	}
}

const TERMINATION_KINDS: ReadonlySet<string> = new Set<DeviceRunTerminationKind>(["exited", "signaled"]);

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A hand that predates senpi#7282 sends no termination: left absent (unknown), never inferred from the signal. Timer
 * provenance is kept only when well formed; a malformed one is dropped rather than read as a timeout.
 */
function terminationOf(value: JsonValue | undefined): { termination?: DeviceRunTermination } {
	if (!isRecord(value)) return {};
	const { kind, timeout } = value;
	if (typeof kind !== "string" || !TERMINATION_KINDS.has(kind)) return {};
	const observed = kind as DeviceRunTerminationKind;
	if (!isRecord(timeout) || timeout.expired !== true || !Array.isArray(timeout.signalsSent)) {
		return { termination: { kind: observed } };
	}
	const signalsSent = timeout.signalsSent.filter((sig): sig is string => typeof sig === "string");
	if (signalsSent.length !== timeout.signalsSent.length) return { termination: { kind: observed } };
	return { termination: { kind: observed, timeout: { expired: true, signalsSent } } };
}

/**
 * A session's {@link DeviceFiles} on a hand (S40): each operation is one `file` message on the scope's lane, after the
 * hand announced the channel in its `hello` (or `unsupported`, sent nowhere). A write over the limit is refused here,
 * before anything is sent; the hand checks the limit again before it reads or writes.
 */
export function createRemoteDeviceFiles(link: HandLink, scope: ExecutionScope, mintId: () => string): DeviceFiles {
	const call = async (
		op: DeviceFileOp,
		args: JsonValue,
		signal: AbortSignal | undefined,
		channel = FILE_CHANNEL,
	): Promise<JsonValue> => {
		const hello = await link.hello(HELLO_WAIT_MS, signal);
		if (signal?.aborted) throw new DeviceFileError("aborted", "the operation was aborted");
		if (hello === undefined || !hello.ops.includes(channel))
			throw new DeviceFileError("unsupported", `the hand serves no ${channel} channel`);
		return valueOf(await link.dispatch({ kind: "file", executionId: mintId(), scope, op, args }, signal));
	};
	return {
		read: async (path, options) => {
			const value = await call("read", { path }, options?.signal);
			if (typeof value !== "string") throw new DeviceFileError("protocol", "malformed read outcome");
			return decodeBase64(value);
		},
		write: async (path, data, options) => {
			if (data.byteLength > FILE_CHANNEL_MAX_BYTES) throw new DeviceFileError("too_large", path);
			const exclusive = options?.exclusive === true;
			await call("write", { path, data: encodeBase64(data), exclusive }, options?.signal);
		},
		list: async (path, options) => {
			const value = await call("list", { path }, options?.signal);
			if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
				throw new DeviceFileError("protocol", "malformed list outcome");
			return value as string[];
		},
		stat: async (path, options) => (await call("stat", { path }, options?.signal)) as unknown as DeviceFileStat,
		rename: async (from, to, options) => {
			await call("rename", { path: from, to }, options?.signal);
		},
		remove: async (path, options) => {
			await call("remove", { path }, options?.signal);
		},
		mkdir: async (path, options) => {
			await call("mkdir", { path }, options?.signal);
		},
		run: async (request, options) => {
			if (request.stdin !== undefined && request.stdin.byteLength > FILE_CHANNEL_MAX_BYTES)
				throw new DeviceFileError("too_large", "stdin");
			const args = {
				path: request.cwd,
				exe: request.exe,
				argv: [...request.argv],
				env: { ...request.env },
				...(request.stdin === undefined ? {} : { stdin: encodeBase64(request.stdin) }),
				...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				activityLock: request.activityLock === true,
			};
			const value = await call("run", args, options?.signal, RUN_CHANNEL);
			if (typeof value !== "object" || value === null || Array.isArray(value))
				throw new DeviceFileError("protocol", "malformed run outcome");
			const { code, signal, stdout, stderr, termination } = value as Record<string, JsonValue>;
			if (typeof stdout !== "string" || typeof stderr !== "string")
				throw new DeviceFileError("protocol", "malformed run outcome");
			return {
				code: typeof code === "number" ? code : null,
				signal: typeof signal === "string" ? signal : null,
				...terminationOf(termination),
				stdout: decodeBase64(stdout),
				stderr,
			};
		},
	};
}
