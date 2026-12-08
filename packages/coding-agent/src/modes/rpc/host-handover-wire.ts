/**
 * The host-side wire of the conditional idle handover: the `begin_handover` request a CLI sends,
 * the answers it gets, the refusal new work gets while a handover is pending, the identity fields
 * `get_protocol_info` gains, and the idle judgement over the session registry.
 *
 * `begin_handover` is answered with `success: true` whatever the verdict, so a client reads one
 * `data` shape: `{ state, operation_id, ... }` for an operation, `{ refused, detail }` for a refusal.
 */

import type { HostInstall } from "./host-install.ts";
import { type EngineBuildIdentity, engineIdentityOf } from "../../core/engine-build-identity.ts";
import { writeDaemonEnvKeys } from "./host-daemon-env.ts";
import { createHostDaemonPaths } from "./host-daemon-paths.ts";
import { handoffHost } from "./host-handoff.ts";
import type { HandoverAnswer, HandoverOutcome, HandoverView, IdleHandoverRequest } from "./host-idle-handover.ts";
import { probeProtocolInfo } from "./host-probe.ts";
import { parseEngineOrdinal } from "./host-protocol-info.ts";
import type { RpcResponse } from "./rpc-types.ts";
import { selectDrainVerdicts } from "./session-drain.ts";
import type { RpcSessionRegistry } from "./session-registry.ts";
import type { Duplex } from "node:stream";

export const BEGIN_HANDOVER_COMMAND = "begin_handover";

const SUCCESSOR_PROBE_TIMEOUT_MS = 10_000;

export function parseBeginHandover(record: Readonly<Record<string, unknown>>): IdleHandoverRequest | string {
	const { operation_id, if_instance_id, if_generation, target_runtime_build_id, launch, host_args, env } = record;
	if (typeof operation_id !== "string" || operation_id === "") return "operation_id must be a non-empty string";
	if (typeof if_instance_id !== "string") return "if_instance_id must be a string";
	if (typeof if_generation !== "number" || !Number.isSafeInteger(if_generation))
		return "if_generation must be an integer";
	if (typeof target_runtime_build_id !== "string") return "target_runtime_build_id must be a string";
	if (!isRecord(launch) || typeof launch.command !== "string" || !isStringArray(launch.args)) {
		return "launch must be { command, args }";
	}
	if (!isStringArray(host_args)) return "host_args must be an array of strings";
	if (!isRecord(env) || !Object.values(env).every((value) => typeof value === "string")) {
		return "env must map names to strings";
	}
	const policy = isRecord(record.policy) ? record.policy : undefined;
	const { agent_dir } = record;
	const mcpPresenterEnforcement = record.mcp_presenter_enforcement;
	if (mcpPresenterEnforcement !== undefined && typeof mcpPresenterEnforcement !== "boolean") {
		return "mcp_presenter_enforcement must be a boolean";
	}
	if (agent_dir !== undefined && (typeof agent_dir !== "string" || agent_dir === "")) {
		return "agent_dir must be a non-empty string";
	}
	const targetEngine = parseTargetEngine(record.target_engine);
	if (targetEngine === null) return "target_engine must be { text, ordinal: [y, m, d, n, epoch] }";
	const allowDowngrade = record.allow_downgrade;
	if (allowDowngrade !== undefined && typeof allowDowngrade !== "boolean") return "allow_downgrade must be a boolean";
	return {
		operationId: operation_id,
		ifInstanceId: if_instance_id,
		ifGeneration: if_generation,
		targetRuntimeBuildId: target_runtime_build_id,
		// A requester of this build launches a successor that reports its startup phases (senpi#4602).
		launch: {
			command: launch.command,
			args: launch.args,
			...(launch.reports_startup === true && { reportsStartup: true }),
		},
		hostArgs: host_args,
		env: env as Readonly<Record<string, string>>,
		...(mcpPresenterEnforcement !== undefined && { mcpPresenterEnforcement }),
		...(policy !== undefined && { policy }),
		...(agent_dir !== undefined && { agentDir: agent_dir }),
		...(targetEngine !== undefined && { targetEngine }),
		...(allowDowngrade === true && { allowDowngrade }),
	};
}

/** `undefined` when the requester sent none (a CLI before senpi#7018), `null` when what it sent is malformed. */
function parseTargetEngine(value: unknown): EngineBuildIdentity | undefined | null {
	if (value === undefined) return undefined;
	if (!isRecord(value) || typeof value.text !== "string") return null;
	const ordinal = parseEngineOrdinal(value.ordinal);
	return ordinal === undefined ? null : engineIdentityOf(value.text, ordinal);
}

export function beginHandoverResponse(id: unknown, answer: HandoverAnswer | string): Record<string, unknown> {
	const data =
		typeof answer === "string"
			? { refused: "invalid_request", detail: answer }
			: answer.kind === "refused"
				? { refused: answer.reason, ...(answer.detail !== undefined && { detail: answer.detail }) }
				: handoverWire(answer.view);
	return {
		...(typeof id === "string" && { id }),
		type: "response",
		command: BEGIN_HANDOVER_COMMAND,
		success: true,
		data,
	};
}

function handoverWire(view: HandoverView): Record<string, unknown> {
	return {
		operation_id: view.operationId,
		state: view.state,
		target_runtime_build_id: view.targetRuntimeBuildId,
		...(view.reason !== undefined && { reason: view.reason }),
		...(view.successor !== undefined && { successor: view.successor }),
		...(view.admitsAgainAt !== undefined && { admits_again_at: new Date(view.admitsAgainAt).toISOString() }),
	};
}

/** What a command carrying new work gets while a handover holds it back. */
export function handoverRefusal(command: { readonly id?: string; readonly type: string }, view: HandoverView): object {
	return {
		...(command.id !== undefined && { id: command.id }),
		type: "response",
		command: command.type,
		success: false,
		error: `handover_pending: ${refusalDetail(view)}`,
		errorCode: "handover_pending",
		errorData: {
			state: view.state,
			operationId: view.operationId,
			targetRuntimeBuildId: view.targetRuntimeBuildId,
			successor: view.successor ?? null,
			...(view.admitsAgainAt !== undefined && { admitsAgainAt: new Date(view.admitsAgainAt).toISOString() }),
		},
	};
}

/** Only a completed handover has a successor that admits work; before that, say when this host admits it again. */
function refusalDetail(view: HandoverView): string {
	const handover = `runtime ${view.targetRuntimeBuildId} (operation ${view.operationId})`;
	switch (view.state) {
		case "handover_pending": {
			const reopens =
				view.admitsAgainAt === undefined
					? "when the handover ends"
					: `when the handover ends, at the latest at ${new Date(view.admitsAgainAt).toISOString()}`;
			return `this host waits for its running work to finish before it hands over to ${handover}; no successor runs yet, and this host admits new work again ${reopens}`;
		}
		case "handover_switching":
			return `this host is starting its successor for ${handover}; retry once the handover completes`;
		case "handover_completed":
			return `this host handed over to ${handover}; new work is admitted by its successor`;
		case "handover_blocked":
			return `the handover to ${handover} was abandoned; retry`;
	}
}

export function withHostIdentity(
	response: RpcResponse,
	runtimeBuildId: string | undefined,
	handover: HandoverView | undefined,
	install?: HostInstall,
): object {
	if (response.command !== "get_protocol_info" || !response.success) return response;
	return {
		...response,
		data: {
			...response.data,
			...(runtimeBuildId !== undefined && { runtimeBuildId }),
			...(install !== undefined && { installPath: install.path, installPresent: install.present }),
			...(handover !== undefined && { handover: handoverWire(handover) }),
		},
	};
}

/**
 * The safe idle point: no session opening (an in-flight request without a session), and every
 * listed session open, without an in-flight request and not busy by its activity snapshot - the
 * same per-session judgement a drain parks by. A retained session with no work is idle.
 */
export function isHostIdle(
	registry: Pick<RpcSessionRegistry, "list" | "peek">,
	inFlight: ReadonlyMap<string | undefined, number>,
): boolean {
	if ((inFlight.get(undefined) ?? 0) > 0) return false;
	const sessions = registry.list();
	// Idle counts park and gone alike, so whether a transcript directory is gone never changes the answer.
	const verdicts = selectDrainVerdicts(
		registry,
		(sessionId) => (inFlight.get(sessionId) ?? 0) > 0,
		() => {},
		() => false,
	);
	return verdicts.park.length + verdicts.gone.length === sessions.length;
}

/**
 * Runs the handover the host decided on: the ordinary generation handoff, launched from the
 * runtime of the CLI that asked, with that CLI's daemon environment. The successor is told the
 * runtime it must report (`EXPECTED_RUNTIME_BUILD_ID_ENV`) and exits before it listens when it
 * computes another one, so a runtime changed since the request leaves this generation serving. The env is applied EXACTLY:
 * every name this host has and the CLI did not send is removed, so the successor does not inherit
 * the old runtime's view of the world.
 */
export async function performIdleHandover(context: {
	readonly request: IdleHandoverRequest;
	readonly socket: string;
	readonly agentDir: string;
	/** Called only when the successor reaches its P7 (senpi#4602). */
	readonly presenterBootstrap?: () => Promise<Duplex | undefined>;
}): Promise<HandoverOutcome> {
	const { request, socket, agentDir } = context;
	const env: Record<string, string | null> = {};
	for (const name of Object.keys(process.env)) env[name] = null;
	Object.assign(env, request.env);
	const result = await handoffHost({
		presenterBootstrap: context.presenterBootstrap,
		mcpPresenterEnforcement: request.mcpPresenterEnforcement,
		socket,
		agentDir,
		hostArgs: request.hostArgs,
		env,
		expectedRuntimeBuildId: request.targetRuntimeBuildId,
		...(request.targetEngine !== undefined && { successorEngine: request.targetEngine }),
		...(request.allowDowngrade === true && { allowDowngrade: true }),
		...(request.policy !== undefined && { policy: request.policy }),
		launch: (argv) => ({
			command: request.launch.command,
			args: [...request.launch.args, ...argv],
			...(request.launch.reportsStartup === true && { reportsStartup: true }),
		}),
	});
	if (result.action === "refuse") {
		return { ok: false, reason: result.detail === undefined ? result.reason : `${result.reason}: ${result.detail}` };
	}
	// Bookkeeping after the socket moved: a failed write must not report a live successor as blocked.
	await writeDaemonEnvKeys(createHostDaemonPaths({ socket, agentDir }), Object.keys(request.env).sort()).catch(
		(cause: unknown) => {
			process.stderr.write(`senpi rpc handover: could not record the daemon environment: ${String(cause)}\n`);
		},
	);
	const successor = await probeProtocolInfo(socket, SUCCESSOR_PROBE_TIMEOUT_MS);
	return {
		ok: true,
		successor: {
			pid: result.pid,
			instanceId: result.instanceId,
			generation: result.generation,
			runtimeBuildId: successor?.runtimeBuildId ?? null,
		},
	};
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}
