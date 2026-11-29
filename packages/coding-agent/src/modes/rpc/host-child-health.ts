/**
 * Whether the host child still answers NEW work, judged by the supervisor's own loop (oh-my-openagent#14659).
 *
 * The child runs every in-process session on one event loop. A child that saturates that loop (or stops accepting)
 * keeps running the turns it already holds, while every new connection the supervisor hops to it is accepted by the
 * kernel and then left unanswered: status, handshakes and new warm/stream work all hang, and nothing says why. The
 * supervisor is a separate process, so it can tell "alive" apart from "answers": every interval it opens a FRESH
 * internal connection and asks `get_protocol_info`, bounded by a deadline. After `CHILD_PROBE_MISSES` misses in a
 * row the child is unresponsive: `HostAdmission` stops hopping new clients to it and answers them itself (a typed
 * `host_unresponsive` refusal, `lifecycle: "unresponsive"` on `get_protocol_info`), so an ensure can hand the socket
 * to a successor while the child keeps every turn it holds. One answer makes it responsive again.
 *
 * The clock and the probe are injected, so the verdict is testable on a virtual clock with a probe that fails on cue.
 */
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import type { HostAdmission } from "./host-admission.ts";
import { parseIdleExitMs } from "./host-lifecycle-policy.ts";
import { supervisorLog } from "./host-supervisor-log.ts";
import { connectInternalConnection } from "./internal-channel.ts";
import { attachJsonlLineReader, MAX_RPC_LINE_CHARACTERS } from "./jsonl.ts";
import { resolveSocketTransportAddress, sendSocketHandshake } from "./socket-transport.ts";

/** The probe interval; each probe's deadline is the same length. */
export const CHILD_PROBE_MS_ENV = "SENPI_RPC_CHILD_PROBE_MS";
export const DEFAULT_CHILD_PROBE_MS = 5_000;
/** Consecutive misses before the child is unresponsive: a loaded host that misses one probe is not. */
export const CHILD_PROBE_MISSES = 3;

export function childProbeIntervalMs(env: Readonly<Record<string, string | undefined>> = process.env): number {
	return parseIdleExitMs(env[CHILD_PROBE_MS_ENV]) ?? DEFAULT_CHILD_PROBE_MS;
}

export interface ChildHealthClock {
	now(): number;
	setTimer(run: () => void, ms: number): { cancel(): void };
}

/** One bounded question to the child: its `get_protocol_info` data, or `undefined` once `signal` aborts or it fails. */
export type ChildProbe = (signal: AbortSignal) => Promise<Readonly<Record<string, unknown>> | undefined>;

export interface ChildUnresponsive {
	readonly since: number;
	/** When the child last answered a probe; `null` when it never did. */
	readonly lastAnsweredAt: number | null;
}

export interface ChildHealthWatchOptions {
	readonly probe: ChildProbe;
	readonly clock: ChildHealthClock;
	readonly intervalMs: number;
	/** Every answer: the child's current protocol info, so the supervisor can still describe it once it stops. */
	readonly onAnswer: (info: Readonly<Record<string, unknown>>) => void;
	readonly onUnresponsive: (state: ChildUnresponsive) => void;
	readonly onAnswering: () => void;
}

export class ChildHealthWatch {
	private misses = 0;
	private lastAnsweredAt: number | null = null;
	private unresponsiveSince: number | undefined;
	private timer: { cancel(): void } | undefined;
	private stopped = false;
	private readonly options: ChildHealthWatchOptions;

	constructor(options: ChildHealthWatchOptions) {
		this.options = options;
	}

	start(): void {
		this.schedule();
	}

	stop(): void {
		this.stopped = true;
		this.timer?.cancel();
	}

	private schedule(): void {
		if (this.stopped) return;
		this.timer = this.options.clock.setTimer(() => void this.tick(), this.options.intervalMs);
	}

	private async tick(): Promise<void> {
		const { clock, probe, intervalMs } = this.options;
		const controller = new AbortController();
		const deadline = clock.setTimer(() => controller.abort(), intervalMs);
		const expired = new Promise<undefined>((resolve) =>
			controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
		);
		// A probe that ignores its signal still loses to the deadline.
		const info = await Promise.race([probe(controller.signal).catch(() => undefined), expired]);
		deadline.cancel();
		controller.abort();
		if (this.stopped) return;
		if (info !== undefined) this.answered(info);
		else this.missed();
		this.schedule();
	}

	private answered(info: Readonly<Record<string, unknown>>): void {
		this.misses = 0;
		this.lastAnsweredAt = this.options.clock.now();
		this.options.onAnswer(info);
		if (this.unresponsiveSince === undefined) return;
		this.unresponsiveSince = undefined;
		this.options.onAnswering();
	}

	private missed(): void {
		this.misses++;
		if (this.misses < CHILD_PROBE_MISSES || this.unresponsiveSince !== undefined) return;
		this.unresponsiveSince = this.options.clock.now();
		this.options.onUnresponsive({ since: this.unresponsiveSince, lastAnsweredAt: this.lastAnsweredAt });
	}
}

export interface ChildEndpoint {
	readonly internalSocket: string;
	readonly internalSecret?: Buffer;
	readonly internalKey?: Buffer;
}

/** The production probe: a fresh internal connection, its handshake, then one observing `get_protocol_info`. */
export function probeChildEndpoint(endpoint: ChildEndpoint): ChildProbe {
	return (signal) =>
		new Promise((resolve) => {
			const socket = createConnection(
				resolveSocketTransportAddress(endpoint.internalSocket, process.platform, endpoint.internalSecret),
			);
			let settled = false;
			const settle = (info: Readonly<Record<string, unknown>> | undefined): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", abort);
				socket.destroy();
				resolve(info);
			};
			const abort = (): void => settle(undefined);
			signal.addEventListener("abort", abort, { once: true });
			socket.once("error", abort);
			socket.once("close", abort);
			const ask = (stream: Duplex): void => {
				stream.once("error", abort);
				stream.once("close", abort);
				attachJsonlLineReader(stream, (line) => settle(probeAnswer(line)), {
					maxLineLength: MAX_RPC_LINE_CHARACTERS,
				});
				stream.write(`${JSON.stringify({ id: CHILD_PROBE_ID, type: "get_protocol_info", observe: true })}\n`);
			};
			if (endpoint.internalSecret) sendSocketHandshake(socket, endpoint.internalSecret);
			if (endpoint.internalKey) connectInternalConnection(socket, endpoint.internalKey).then(ask, abort);
			else socket.once("connect", () => ask(socket));
		});
}

const CHILD_PROBE_ID = "supervisor-child-health";

function probeAnswer(line: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const reply: unknown = JSON.parse(line);
		if (!isRecord(reply) || reply.id !== CHILD_PROBE_ID || reply.success !== true) return undefined;
		return isRecord(reply.data) ? reply.data : undefined;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The supervisor's watch over its child: transitions reach the admission gate and stderr once each. */
export function watchChildHealth(endpoint: ChildEndpoint, admission: HostAdmission): () => void {
	const watch = new ChildHealthWatch({
		probe: probeChildEndpoint(endpoint),
		clock: {
			now: Date.now,
			setTimer: (run, ms) => {
				const timer = setTimeout(run, ms);
				timer.unref();
				return { cancel: () => clearTimeout(timer) };
			},
		},
		intervalMs: childProbeIntervalMs(),
		onAnswer: (info) => admission.observe(info),
		onUnresponsive: (state) => {
			admission.markUnresponsive(state);
			supervisorLog(
				`host child stopped answering new connections (${CHILD_PROBE_MISSES} probes missed; last answer ${state.lastAnsweredAt === null ? "never" : new Date(state.lastAnsweredAt).toISOString()}); new clients are refused with host_unresponsive and the turns it holds keep running`,
			);
		},
		onAnswering: () => {
			admission.markAnswering();
			supervisorLog("host child answers new connections again; new clients reach it");
		},
	});
	watch.start();
	return () => watch.stop();
}
