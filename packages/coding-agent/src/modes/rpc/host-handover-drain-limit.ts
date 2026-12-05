/**
 * What bounds a generation after it handed over to its successor (omo#10091). Its sessions finish their running turns
 * and queued input here and park as they settle; nothing ends a running turn or a live machine terminal for the
 * handover. At the limit this generation stops taking NEW turns (`admits`), so a client cannot keep a superseded host
 * alive forever: each session parks once its running turn ends, its client reopens it on the successor, and the host
 * exits after its last session through the drain. The only forced end is for a host stuck with nothing running: past
 * the limit, two looks in a row that find no running turn and no machine work end it (`onStuck`).
 */
import { parseIdleExitMs } from "./host-lifecycle-policy.ts";

/** senpi#7427, omo#10091: how long a handed-over host takes new turns before it closes them. */
export const IDLE_HANDOVER_WAIT_LIMIT_MS = 10 * 60_000;
export const IDLE_HANDOVER_LIMIT_MS_ENV = "SENPI_RPC_IDLE_HANDOVER_LIMIT_MS";
/** The longest limit honored. A timer above 2^31-1 ms fires after 1 ms, so a larger value is clamped to this one. */
export const IDLE_HANDOVER_LIMIT_MAX_MS = 24 * 60 * 60_000;
/** How often a host past its limit looks for live work. */
export const DRAIN_STUCK_CHECK_MS = 30_000;

/** The operator's `SENPI_RPC_IDLE_HANDOVER_LIMIT_MS` (a positive integer, clamped), else the default. */
export function idleHandoverLimitMs(env: Readonly<Record<string, string | undefined>>): number {
	const parsed = parseIdleExitMs(env[IDLE_HANDOVER_LIMIT_MS_ENV]);
	return parsed === undefined ? IDLE_HANDOVER_WAIT_LIMIT_MS : Math.min(parsed, IDLE_HANDOVER_LIMIT_MAX_MS);
}

/** Input that would start or extend a turn. Steering too: it extends a running turn. `abort` and reads stay. */
const NEW_TURN_COMMANDS: ReadonlySet<string> = new Set([
	"prompt",
	"steer",
	"follow_up",
	"send_custom_message",
	"continue_from_leaf",
	"resume_session",
	"append_user_message",
	"bash",
	"compact",
	"wake",
	"admit_external_message",
	"edit_assistant_message",
	"edit_user_message",
]);

export interface HandoverDrainLimitOptions {
	readonly limitMs: number;
	/** A running turn or live machine work on this host; while there is any, the host is never ended. */
	readonly liveWork?: () => boolean;
	/** Called once new turns close, after `admits` refuses them. */
	readonly onLimit?: (limitMs: number) => void;
	/** Ends a host past its limit that holds nothing running: its ordinary shutdown. */
	readonly onStuck?: () => void;
	readonly log?: (line: string) => void;
}

export class HandoverDrainLimit {
	private readonly options: HandoverDrainLimitOptions;
	private closed = false;
	/** Set by `dispose`: a host shutting down arms nothing and announces nothing afterwards. */
	private disposed = false;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: HandoverDrainLimitOptions) {
		this.options = options;
	}

	/** Unref'd: the work still running keeps this host alive, never the limit itself. */
	start(operationId: string): void {
		if (this.disposed) return;
		this.clearTimer();
		this.timer = setTimeout(() => this.reach(operationId), this.options.limitMs);
		this.timer.unref?.();
	}

	admits(commandType: string): boolean {
		return !this.closed || !NEW_TURN_COMMANDS.has(commandType);
	}

	dispose(): void {
		this.disposed = true;
		this.clearTimer();
	}

	private clearTimer(): void {
		// One handle for both the limit timeout and the check interval; clearTimeout clears either.
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
	}

	private reach(operationId: string): void {
		this.timer = undefined;
		if (this.disposed) return;
		this.closed = true;
		const { limitMs, log } = this.options;
		log?.(`handover ${operationId}: ${limitMs} ms after the successor took over; new turns go to the successor`);
		this.options.onLimit?.(limitMs);
		// The announcement may have ended this host.
		if (this.disposed) return;
		let idleLooks = 0;
		this.timer = setInterval(() => {
			if (this.disposed) return;
			if (this.liveWorkNow()) {
				idleLooks = 0;
				return;
			}
			if (++idleLooks < 2) return;
			this.dispose();
			log?.(`handover ${operationId}: nothing running and the host has not exited; ending it`);
			this.options.onStuck?.();
		}, DRAIN_STUCK_CHECK_MS);
		this.timer.unref?.();
	}

	/** Work that cannot be read is taken as running: a failed check never ends a host. */
	private liveWorkNow(): boolean {
		try {
			return this.options.liveWork?.() ?? false;
		} catch (cause) {
			this.options.log?.(`handover live-work check failed, keeping the host: ${String(cause)}`);
			return true;
		}
	}
}
