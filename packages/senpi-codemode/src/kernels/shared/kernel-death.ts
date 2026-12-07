import { constants } from "node:os";
import type { EvalKernelResult, EvalLanguage } from "../../tool/types.ts";

/** How the session manager hears that a kernel's interpreter died. */
export interface KernelLifecycle {
	/** Called once when the interpreter died on its own; the kernel then keeps its unstarted cells for `drainPending`. */
	readonly onDeath?: (reason: string) => void;
}

/** The wording a restart notice uses for an exit nobody asked for: "signal 9", "exit code 1". */
export function describeExit(code: number | null, signal: string | null): string {
	if (signal !== null) {
		const number = Object.entries(constants.signals).find(([name]) => name === signal)?.[1];
		return `signal ${number ?? signal}`;
	}
	return code === null ? "an exit with no status" : `exit code ${code}`;
}

/** Globals and recent `%load` paths a lost kernel held, as its settled results reported them. */
export interface LostGlobals {
	readonly names: readonly string[];
	readonly count: number;
	readonly loadedPaths?: readonly string[];
}

export const NAMED_LOST_GLOBALS = 50;
export const MAX_LOST_LOADED_PATHS = 12;

export function hasLostState(lost: LostGlobals | undefined): boolean {
	return lost !== undefined && (lost.count > 0 || (lost.loadedPaths?.length ?? 0) > 0);
}

export function appendLoadedPath(existing: readonly string[] | undefined, path: string | undefined): readonly string[] {
	const current = existing ?? [];
	if (path === undefined || path.length === 0) return current;
	const next = current.filter((item) => item !== path);
	next.push(path);
	return next.length > MAX_LOST_LOADED_PATHS ? next.slice(-MAX_LOST_LOADED_PATHS) : next;
}

export function lostGlobalNames(lost: LostGlobals | undefined): readonly string[] {
	if (lost === undefined || lost.count === 0) return [];
	return lost.names.slice(0, NAMED_LOST_GLOBALS);
}

export function restartNotice(language: EvalLanguage, reason: string, lost?: LostGlobals): string {
	return `[${language} kernel was restarted after ${reason}; every global is lost${lostPhrase(lost)}]`;
}

/** The first result of a session's kernel when an earlier kernel of the same session ended with globals defined. */
export function replacedKernelNotice(language: EvalLanguage, lost: LostGlobals): string {
	return `[${language} kernel is new: this session's previous ${language} kernel ended (session reload, host restart, or resume), so every global it held is gone${lostPhrase(lost)}]`;
}

export function isReplacedKernelNotice(language: EvalLanguage, notice: string): boolean {
	return notice.startsWith(`[${language} kernel is new: this session's previous ${language} kernel ended `);
}

function lostPhrase(lost: LostGlobals | undefined): string {
	if (!hasLostState(lost) || lost === undefined) return "";
	const parts: string[] = [];
	if (lost.count > 0) {
		const named = lostGlobalNames(lost);
		if (named.length === 0) {
			parts.push(`Lost: ${lost.count} globals`);
		} else {
			const more = lost.count - named.length;
			parts.push(`Lost: ${named.join(", ")}${more > 0 ? ` and ${more} more (${lost.count} total)` : ""}`);
		}
	}
	const loaded = (lost.loadedPaths ?? []).slice(-MAX_LOST_LOADED_PATHS);
	if (loaded.length > 0) {
		parts.push(`Loaded: ${loaded.join(", ")}`);
	}
	return parts.length === 0 ? "" : `. ${parts.join(". ")}`;
}

const EVAL_KERNEL_UNAVAILABLE = "eval_kernel_unavailable";

/** A queued cell that never ran: its kernel died again before the replacement finished one cell. */
export class KernelUnavailableError extends Error {
	readonly name = "KernelUnavailableError";
	readonly code = EVAL_KERNEL_UNAVAILABLE;

	constructor(language: EvalLanguage, reason: string) {
		super(
			`${EVAL_KERNEL_UNAVAILABLE}: the ${language} kernel died again (${reason}) before its replacement finished a cell; this cell never ran. Run it again to start a fresh kernel.`,
		);
	}
}

export function unstartedResult(cellId: string, message: string): EvalKernelResult {
	return { type: "result", cellId, ok: false, error: { message }, durationMs: 0, kernelState: "not-run" };
}
