const DEFAULT_NESTED_TOOL_TIMEOUT_MS = 1_800_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const EXPLICIT_DEADLINE_GRACE_MS = 500;
const BASH_DEADLINE_GRACE_MS = 6_000;

class NestedToolTimeoutError extends Error {
	readonly code = "nested_tool_timeout";
	readonly toolName: string;
	readonly timeoutMs: number;

	constructor(toolName: string, timeoutMs: number) {
		super(`tool.${toolName}() timed out after ${formatDeadline(timeoutMs)}`);
		this.name = "NestedToolTimeoutError";
		this.toolName = toolName;
		this.timeoutMs = timeoutMs;
	}
}

function formatDeadline(ms: number): string {
	return ms % 1_000 === 0 ? `${ms / 1_000}s` : `${(ms / 1_000).toFixed(1)}s`;
}

function positiveFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function clampTimeoutMs(ms: number): number {
	return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(ms)));
}

function explicitDeadlineMs(toolName: string, args: unknown): number | undefined {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
	if (toolName === "monitor") return undefined;
	if (toolName === "bash" && Reflect.get(args, "run_in_background") === true) return undefined;
	const graceMs = toolName === "bash" ? BASH_DEADLINE_GRACE_MS : EXPLICIT_DEADLINE_GRACE_MS;
	const seconds = positiveFiniteNumber(Reflect.get(args, "timeout"));
	if (seconds !== undefined) return clampTimeoutMs(seconds * 1_000 + graceMs);
	const ms =
		positiveFiniteNumber(Reflect.get(args, "timeoutMs")) ?? positiveFiniteNumber(Reflect.get(args, "timeout_ms"));
	if (ms !== undefined) return clampTimeoutMs(ms + graceMs);
	return undefined;
}

function resolveNestedToolDeadlineMs(toolName: string, args: unknown, defaultMs: number): number {
	return explicitDeadlineMs(toolName, args) ?? clampTimeoutMs(defaultMs);
}

export async function withNestedToolDeadline<T>(
	toolName: string,
	args: unknown,
	parentSignal: AbortSignal,
	run: (signal: AbortSignal) => Promise<T>,
	defaultTimeoutMs = DEFAULT_NESTED_TOOL_TIMEOUT_MS,
): Promise<T> {
	const deadlineMs = resolveNestedToolDeadlineMs(toolName, args, defaultTimeoutMs);
	const callAbort = new AbortController();
	const signal = AbortSignal.any([parentSignal, callAbort.signal]);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const pending = run(signal);
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			const error = new NestedToolTimeoutError(toolName, deadlineMs);
			callAbort.abort(error);
			reject(error);
		}, deadlineMs);
	});
	try {
		return await Promise.race([pending, timeoutPromise]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (timedOut) {
			void pending.catch(() => {});
		}
	}
}
