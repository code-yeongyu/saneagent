/**
 * What stands between a parsed command and the session router on a multi-session host: the
 * conditional idle handover's own request (`begin_handover`), the in-flight count `drain_if_idle`
 * reads, and the runtime identity `get_protocol_info` reports. A host without hooks routes every
 * command exactly as before.
 */

import { randomUUID } from "node:crypto";
import { agentDirMismatch } from "./host-handoff-agent-dir.ts";
import { HOST_MINTED_ID_PREFIX } from "./client-admission-record.ts";
import {
	BEGIN_HANDOVER_COMMAND,
	beginHandoverResponse,
	handoverLimitRefusal,
	parseBeginHandover,
	withHostIdentity,
} from "./host-handover-wire.ts";
import { HostIdleHandover, type HostIdleHandoverOptions } from "./host-idle-handover.ts";
import { type HostInstall, readHostInstall } from "./host-install.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import type { ConditionalDrainDecision } from "./host-conditional-drain.ts";
import { hostInstanceId } from "./protocol-identity.ts";
import type { SessionWorkState } from "./session-drain.ts";

export interface HostCoreHooks {
	/** Synchronous child transaction; installed by createHostCore, never a client-side census. */
	readonly conditionalDrain?: (instanceId: string) => ConditionalDrainDecision;
	/** Socket host closes its accept guard and starts its ordinary announcement in this same step. */
	readonly onConditionalDrain?: () => void;
	/** The runtime this host loaded at startup, reported by `get_protocol_info`. */
	readonly runtimeBuildId?: string;
	/** The runtime root this host runs: `get_protocol_info` reports it and whether it is still on disk (senpi#7086). */
	readonly installPath?: string;
	/** Present on a host that can hand over to another runtime (a POSIX socket host). */
	readonly handover?: HostIdleHandoverOptions;
	/** This host's agent dir and public socket: a `begin_handover` naming another agent dir is refused (#3560). */
	readonly endpoint?: { readonly agentDir: string; readonly socket: string };
	/** Called with the in-process registry's session count after every open and close. */
	readonly onSessionCountChange?: (size: number) => void;
	/**
	 * Gate on the handover-parked reopen watch: returns false once this host is draining, so a
	 * predecessor never reopens into its own registry a session it just parked for its successor
	 * (senpi#3282). When omitted the watch always reopens.
	 */
	readonly shouldReopenParked?: () => boolean;
	/**
	 * Work outside the session registry (`machine_op` ops and terminals, senpi#6752): it keeps the host from being idle,
	 * and is held from the start of a handover's switch until that handover is blocked.
	 */
	readonly machineWork?: MachineWorkGate;
	/** Whether any session runs a turn, queued input, bash or compaction: a handed-over host is never ended under it. */
	readonly runningWork?: () => boolean;
	/** Per-session running state for R1/R3: only `"running"` admits input into an active turn past the limit. */
	readonly sessionWork?: (sessionId: string | undefined) => SessionWorkState;
	/** Called synchronously at the handover limit BEFORE `onDrainLimit` announces it, so sessions hold follow-ups first. */
	readonly holdFollowUpsForHandover?: () => void;
}

export interface MachineWorkGate {
	busy(): boolean;
	hold(): void;
	release(): void;
}

export class HostCoreGate {
	readonly handover: HostIdleHandover | undefined;
	private readonly runtimeBuildId: string | undefined;
	private readonly installPath: string | undefined;
	/** Read again before every `begin_handover` is judged, so the idle handover sees the install as it is now. */
	private installPresent: boolean | undefined;
	private readonly endpoint: HostCoreHooks["endpoint"];
	private inFlight = 0;
	private readonly answering = new Set<Promise<void>>();
	private readonly route: (command: RpcCommand) => Promise<RpcResponse | undefined>;
	private readonly hooks: HostCoreHooks;

	constructor(route: (command: RpcCommand) => Promise<RpcResponse | undefined>, hooks: HostCoreHooks) {
		this.route = route;
		this.hooks = hooks;
		this.runtimeBuildId = hooks.runtimeBuildId;
		this.installPath = hooks.installPath;
		this.endpoint = hooks.endpoint;
		const handover = hooks.handover;
		this.handover =
			handover === undefined
				? undefined
				: new HostIdleHandover({
						...handover,
						identity: () => ({ ...handover.identity(), installPresent: this.installPresent }),
						liveWork: () => (hooks.machineWork?.busy() ?? false) || (hooks.runningWork?.() ?? false),
						holdNewWork: () => hooks.machineWork?.hold(),
						releaseNewWork: () => hooks.machineWork?.release(),
						onDrainLimit: (limitMs) => {
							// Hold follow-ups on every open session BEFORE announcing `host_handover_limit`,
							// so any follow-up queued right after the announcement cannot start on the predecessor.
							hooks.holdFollowUpsForHandover?.();
							handover.onDrainLimit?.(limitMs);
						},
					});
	}

	/** Answers a `begin_handover` record through `deliver` and returns true, or returns false for anything else. */
	async intercept(parsed: unknown, deliver: (answer: object) => Promise<void>): Promise<boolean> {
		if (isRecord(parsed) && parsed.type === "drain_if_idle") {
			// Register the answer before the transaction can start an empty-host shutdown.
			const answering = Promise.resolve().then(() => {
				const id = typeof parsed.id === "string" ? parsed.id : undefined;
				let data: ConditionalDrainDecision;
				if (typeof parsed.instanceId !== "string" || parsed.instanceId !== hostInstanceId())
					data = { action: "refuse", reason: "unknown_owner" };
				else if (this.inFlight > 0 || this.hooks.machineWork?.busy() || this.handover?.view() !== undefined)
					data = { action: "refuse", reason: "host_busy" };
				else
					data = this.hooks.conditionalDrain?.(parsed.instanceId) ?? {
						action: "refuse",
						reason: "drain_unsupported",
					};
				return deliver({ id, type: "response", command: "drain_if_idle", success: true, data });
			});
			this.answering.add(answering);
			try {
				await answering;
			} finally {
				this.answering.delete(answering);
			}
			return true;
		}
		if (!isRecord(parsed) || parsed.type !== BEGIN_HANDOVER_COMMAND) return false;
		const answering = this.answerBegin(parsed).then(deliver);
		this.answering.add(answering);
		try {
			await answering;
		} finally {
			this.answering.delete(answering);
		}
		return true;
	}

	private async answerBegin(parsed: Readonly<Record<string, unknown>>): Promise<object> {
		if (this.handover === undefined) {
			return beginHandoverResponse(parsed.id, { kind: "refused", reason: "handover_unsupported" });
		}
		const request = parseBeginHandover(parsed);
		if (typeof request === "string") return beginHandoverResponse(parsed.id, request);
		this.installPresent = (await this.currentInstall())?.present;
		// Settled before `begin` so its claim on the operation stays free of awaits.
		const detail =
			request.agentDir === undefined || this.endpoint === undefined
				? undefined
				: await agentDirMismatch(this.endpoint.socket, request.agentDir, this.endpoint.agentDir);
		return beginHandoverResponse(
			parsed.id,
			detail === undefined
				? await this.handover.begin(request)
				: { kind: "refused", reason: "foreign_agent_dir", detail },
		);
	}

	/**
	 * Settles once every `begin_handover` being answered has its answer. A host idle at once drains
	 * the moment its successor takes the socket, and its shutdown waits here so the caller that asked
	 * is told the outcome instead of reading a closed connection.
	 */
	async answered(): Promise<void> {
		while (this.answering.size > 0) await Promise.allSettled([...this.answering]);
	}

	async dispatch(command: RpcCommand): Promise<object | undefined> {
		let routedCommand: RpcCommand = command;
		const decision = this.handover?.limitDecision(command) ?? "admit";
		if (decision === "refuse") return handoverLimitRefusal(command);
		if (decision === "running_session") {
			const sessionId =
				"sessionId" in command && typeof command.sessionId === "string" ? command.sessionId : undefined;
			const work = this.sessionWorkNow(sessionId);
			if (work !== "running") return handoverLimitRefusal(command);
			// Ensure follow-ups and queued prompts admitted past the limit carry an id so the pending-input
			// journal and admission ledger preserve them across the park into the successor (omo#10091 R1).
			if ((command.type === "follow_up" || command.type === "prompt") && command.clientMessageId === undefined) {
				routedCommand = {
					...command,
					clientMessageId: `${HOST_MINTED_ID_PREFIX}handover:${randomUUID()}`,
				};
			}
		}
		this.inFlight++;
		let response: RpcResponse | undefined;
		try {
			response = await this.route(routedCommand);
		} finally {
			this.inFlight--;
		}
		if (response === undefined) return undefined;
		const install = response.command === "get_protocol_info" ? await this.currentInstall() : undefined;
		return withHostIdentity(response, this.runtimeBuildId, this.handover?.view(), install);
	}

	private sessionWorkNow(sessionId: string | undefined): SessionWorkState {
		if (this.hooks.sessionWork === undefined) return "unreadable";
		try {
			return this.hooks.sessionWork(sessionId);
		} catch {
			return "unreadable";
		}
	}

	private currentInstall(): Promise<HostInstall | undefined> {
		return this.installPath === undefined ? Promise.resolve(undefined) : readHostInstall(this.installPath);
	}
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
