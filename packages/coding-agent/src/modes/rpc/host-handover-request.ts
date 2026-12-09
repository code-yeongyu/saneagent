/**
 * `senpi host handoff --when idle --operation <id> --if-instance <id> --if-generation <n> --target-build <id>`:
 * the client half of the conditional idle handover.
 *
 * The CLI may only ask for its OWN runtime: the successor is launched from this process's runtime
 * with the launch spec's extensions, so `--target-build` must be the `runtimeBuildId` this process
 * computes for that spec (`target_build_mismatch` otherwise). It checks what it can before asking -
 * the host serving the socket is the named generation, and it advertises the handover - and then
 * hands the operation to the HOST (`begin_handover`), which owns it from there (`host-idle-handover.ts`).
 *
 * Answers, exit 0: `handover_completed` (the successor now serves, or the target already serves the
 * socket - a repeated request after completion), `handover_pending` (a host before senpi#8345, which
 * waits for its running work before it starts the successor; `host status` shows the operation). Exit 3: `stale_generation`,
 * `handover_blocked`, `handover_in_progress`, `target_build_mismatch`, `handover_unsupported`, `no_host`.
 * Exit 1 `handover_reply_lost`: the host did not answer and the socket does not serve the target, so
 * the operation's fate is unknown until `host status` is read again.
 */
import { engineBuildIdentity } from "../../core/engine-build-identity.ts";
import { daemonEnvironment, daemonEnvOverrides } from "./host-daemon-env.ts";
import { createHostDaemonPaths } from "./host-daemon-paths.ts";
import { readHostRegistration } from "./host-daemon-registration.ts";
import type { HostProtocolInfo } from "./host-decision.ts";
import { foreignAgentDirRefusal, localForeignAgentDirRefusal } from "./host-handoff-agent-dir.ts";
import { installGoneReplaces } from "./host-install-rule.ts";
import { BEGIN_HANDOVER_COMMAND } from "./host-handover-wire.ts";
import { defaultHostLaunch } from "./host-launch.ts";
import type { ResolvedHostLaunchSpec } from "./host-launch-spec.ts";
import {
	clientRuntimeBuildId,
	HOST_EXIT_ERROR,
	HOST_EXIT_OK,
	type HostOutcome,
	identityPayload,
	refusal,
} from "./host-outcome.ts";
import { probeProtocolInfo, requestOnSocket } from "./host-probe.ts";
import { isIdentityRefusal, probeOrIdentityRefusal } from "./host-identity-refusal.ts";
import { childStalledStopMaxMs } from "./host-stalled-evidence.ts";
import { startupEnvelope } from "./host-startup-policy.ts";
import { RUNTIME_IDENTITY_HANDOVER_CAPABILITY } from "./runtime-build-id.ts";

export interface IdleHandoverTerms {
	readonly operationId: string;
	readonly ifInstanceId: string;
	readonly ifGeneration: number;
	readonly targetRuntimeBuildId: string;
	/** `--allow-downgrade`: the host may hand over even when this CLI's engine is older than its own (senpi#7018). */
	readonly allowDowngrade?: boolean;
}

const PROBE_TIMEOUT_MS = 10_000;

export async function idleHandoverOutcome(
	target: { readonly socket: string; readonly agentDir: string },
	spec: ResolvedHostLaunchSpec,
	terms: IdleHandoverTerms,
	mcpPresenterEnforcement?: boolean,
): Promise<HostOutcome> {
	const { socket } = target;
	if (process.platform === "win32") {
		return refusal("refuse", undefined, { reason: "upgrade_unsupported", socket, operationId: terms.operationId });
	}
	const local = await localForeignAgentDirRefusal(socket, target.agentDir);
	if (local)
		return refusal("refuse", undefined, {
			reason: local.reason,
			socket,
			operationId: terms.operationId,
			detail: local.detail,
		});
	const probed = await probeOrIdentityRefusal(() => probeProtocolInfo(socket, PROBE_TIMEOUT_MS));
	if (isIdentityRefusal(probed))
		return refusal("refuse", undefined, {
			reason: probed.refused,
			socket,
			operationId: terms.operationId,
			detail: probed.detail,
		});
	const before = probed;
	const refuse = (reason: string, extra: Record<string, unknown> = {}) =>
		refusal("refuse", before, { reason, socket, operationId: terms.operationId, ...extra });
	const foreign = before === undefined ? undefined : await foreignAgentDirRefusal(socket, target.agentDir, before);
	if (foreign) return refuse(foreign.reason, { detail: foreign.detail });
	const client = await clientRuntimeBuildId(spec);
	if (client !== terms.targetRuntimeBuildId) {
		return refuse("target_build_mismatch", {
			detail: `this CLI launches ${client ?? "a runtime it cannot read"}`,
			clientRuntimeBuildId: client,
		});
	}
	if (before === undefined) return refuse("no_host");
	const namedGeneration = before.instanceId === terms.ifInstanceId && before.generation === terms.ifGeneration;
	if (before.runtimeBuildId === terms.targetRuntimeBuildId) {
		// Another generation already serves the target: a repeated request after the handover completed.
		if (!namedGeneration) return answered(target, "handover_completed", before, terms, null);
		// The named generation runs the target build itself: nothing to hand over while its install is present (senpi#7086).
		if (!installGoneReplaces(before.installPresent))
			return refuse("already_current", { detail: before.runtimeBuildId ?? null });
	}
	if (!namedGeneration) {
		return refuse("stale_generation", {
			detail: `the socket is served by ${before.instanceId ?? "an unnamed host"} generation ${before.generation ?? "?"}`,
		});
	}
	if (!before.capabilities.includes(RUNTIME_IDENTITY_HANDOVER_CAPABILITY)) return refuse("handover_unsupported");
	const reply = await requestOnSocket(
		socket,
		beginHandoverCommand(target, spec, terms, mcpPresenterEnforcement),
		// I: a host idle at once hands over before answering, so the reply covers its lock wait W, the
		// handoff it then holds (H) and a reply margin (senpi#4602).
		startupEnvelope(childStalledStopMaxMs()).handoverReply,
	);
	if (!isRecord(reply)) return reconcileLostReply(target, terms, before);
	if (typeof reply.refused === "string") {
		return refuse(reply.refused, typeof reply.detail === "string" ? { detail: reply.detail } : {});
	}
	if (reply.state === "handover_blocked") {
		return refuse("handover_blocked", { detail: reply.reason ?? null, handover: reply });
	}
	if (reply.state === "handover_completed") {
		return answered(target, "handover_completed", await probeProtocolInfo(socket, PROBE_TIMEOUT_MS), terms, reply);
	}
	return answered(target, "handover_pending", before, terms, reply);
}

function beginHandoverCommand(
	target: { readonly agentDir: string },
	spec: ResolvedHostLaunchSpec,
	terms: IdleHandoverTerms,
	mcpPresenterEnforcement?: boolean,
): Record<string, unknown> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(
		daemonEnvironment(process.env, daemonEnvOverrides(process.env, spec.env)),
	)) {
		if (value !== undefined) env[name] = value;
	}
	const launch = defaultHostLaunch([]);
	return {
		type: BEGIN_HANDOVER_COMMAND,
		operation_id: terms.operationId,
		if_instance_id: terms.ifInstanceId,
		if_generation: terms.ifGeneration,
		target_runtime_build_id: terms.targetRuntimeBuildId,
		// The successor runs THIS CLI's runtime, so this CLI's engine is the one the host judges (senpi#7018).
		target_engine: { text: engineBuildIdentity().text, ordinal: engineBuildIdentity().ordinal },
		...(terms.allowDowngrade === true && { allow_downgrade: true }),
		agent_dir: target.agentDir,
		launch: { command: launch.command, args: launch.args, reports_startup: true },
		host_args: spec.hostArgs,
		env,
		...(mcpPresenterEnforcement === true && { mcp_presenter_enforcement: true }),
		...(spec.policy !== undefined && { policy: spec.policy }),
	};
}

/** No answer is not a verdict: the socket says whether the target serves it now. */
async function reconcileLostReply(
	target: { readonly socket: string; readonly agentDir: string },
	terms: IdleHandoverTerms,
	before: HostProtocolInfo,
): Promise<HostOutcome> {
	const now = await probeProtocolInfo(target.socket, PROBE_TIMEOUT_MS);
	if (now?.runtimeBuildId === terms.targetRuntimeBuildId) {
		return answered(target, "handover_completed", now, terms, null);
	}
	return {
		exitCode: HOST_EXIT_ERROR,
		payload: {
			action: "error",
			reason: "handover_reply_lost",
			operationId: terms.operationId,
			...identityPayload(target.socket, await servingPid(target), now ?? before),
		},
	};
}

async function answered(
	target: { readonly socket: string; readonly agentDir: string },
	action: "handover_completed" | "handover_pending",
	host: HostProtocolInfo | undefined,
	terms: IdleHandoverTerms,
	handover: Readonly<Record<string, unknown>> | null,
): Promise<HostOutcome> {
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action,
			...identityPayload(target.socket, await servingPid(target), host),
			operationId: typeof handover?.operation_id === "string" ? handover.operation_id : terms.operationId,
			clientRuntimeBuildId: terms.targetRuntimeBuildId,
			handover,
		},
	};
}

/** The supervisor pid the daemon directory names as serving the socket; 0 when none is recorded. */
async function servingPid(target: { readonly socket: string; readonly agentDir: string }): Promise<number> {
	const registered = await readHostRegistration(createHostDaemonPaths(target));
	return registered?.record.pid ?? 0;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
