/**
 * `senpi host ensure`, performed: the request's answer and exit code, split out of `host-runner.ts`. The answer
 * carries where the ensure's time went (`startup`, senpi#7818): its own steps and, for a generation it started,
 * the start attempt's phases. Each phase, and each step over `SLOW_STARTUP_STEP_MS`, is also named on stderr as it
 * completes, so an ensure its caller ends mid-start still said how far it got (senpi#7818).
 */
import type { Duplex } from "node:stream";
import { daemonEnvKeys, daemonEnvOverrides, writeDaemonEnvKeys } from "./host-daemon-env.ts";
import { createHostDaemonPaths } from "./host-daemon-paths.ts";
import {
	decideHostAction,
	type HostDecisionPolicy,
	HostEnsureRefusedError,
	type HostProtocolInfo,
} from "./host-decision.ts";
import { type EnsuredHost, ensureHost } from "./host-ensure.ts";
import type { ResolvedHostLaunchSpec } from "./host-launch-spec.ts";
import {
	clientRuntimeBuildId,
	decisionClient,
	HOST_EXIT_OK,
	HOST_PROBE_TIMEOUT_MS,
	type HostOutcome,
	identityPayload,
	refusal,
} from "./host-outcome.ts";
import { probeProtocolInfo } from "./host-probe.ts";
import { StepTimer, startupMarkLine, startupPhaseSpans } from "./host-startup-timeline.ts";
import { hostUnitPayload } from "./host-unit-placement.ts";

interface EnsureTarget {
	readonly socket: string;
	readonly agentDir: string;
}

export async function ensureOutcome(
	target: EnsureTarget,
	spec: ResolvedHostLaunchSpec,
	policy: HostDecisionPolicy,
	presenterBootstrap?: Duplex,
	mcpPresenterEnforcement?: boolean,
): Promise<HostOutcome> {
	const write = (line: string): void => void process.stderr.write(`${line}\n`);
	const timer = new StepTimer(undefined, write);
	const before = await timer.step("probe_before", () => probeProtocolInfo(target.socket, HOST_PROBE_TIMEOUT_MS));
	if (policy === "fallback") {
		// `fallback` is the caller saying it can live without a host. The decision is made HERE
		// because an ensure always produces a host or fails: it has no fallback answer of its own.
		const decision = decideHostAction(decisionClient(), before, "fallback");
		if (decision.action === "fallback") {
			return refusal("fallback", before, { reason: decision.reason, socket: target.socket });
		}
	}
	let ensured: EnsuredHost;
	try {
		ensured = await timer.step("ensure", () =>
			ensureHost({
				socket: target.socket,
				presenterBootstrap,
				mcpPresenterEnforcement,
				agentDir: target.agentDir,
				hostArgs: spec.hostArgs,
				env: daemonEnvOverrides(process.env, spec.env),
				policy: spec.policy,
				upgrade: policy === "upgrade" ? "if-engine-differs" : "never",
				onStartupMark: (mark) => write(startupMarkLine(mark)),
			}),
		);
	} catch (error: unknown) {
		if (!(error instanceof HostEnsureRefusedError)) throw error;
		return refusal("refuse", before, {
			reason: error.reason,
			socket: target.socket,
			...(error.detail !== undefined && { detail: error.detail }),
			...(error.holder !== undefined && { holder: error.holder }),
			...(error.retryAfterMs !== undefined && { retry_after_ms: error.retryAfterMs }),
		});
	}
	const host = await timer.step("probe_after", () =>
		probeProtocolInfo(target.socket, HOST_PROBE_TIMEOUT_MS).finally(ensured.release),
	);
	// Only a spawn grants an environment; a reuse inherited whatever the client that started it did.
	if (!ensured.reused) await timer.step("env_scope", () => recordEnvScope(target, spec));
	const unit = await timer.step("unit", () => hostUnitPayload(ensured.pid, host?.instanceId));
	const clientBuildId = await timer.step("client_runtime_build_id", () => clientRuntimeBuildId(spec));
	const phases = startupPhaseSpans(ensured.startup ?? []);
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: ensureAction(ensured.reused, before, host),
			...identityPayload(target.socket, ensured.pid, host),
			...unit,
			clientRuntimeBuildId: clientBuildId,
			reused: ensured.reused,
			...(ensured.presenterEnrollment !== undefined && { presenterEnrollment: ensured.presenterEnrollment }),
			startup: { steps_ms: timer.stepsMs, phases },
		},
	};
}

/**
 * What an ensure DID. A handoff and a fresh start both report `reused: false`, so the instance id is
 * what tells them apart: a handoff replaced the process behind a socket somebody was already serving.
 */
function ensureAction(
	reused: boolean,
	before: HostProtocolInfo | undefined,
	after: HostProtocolInfo | undefined,
): string {
	if (reused) return "reuse";
	return before !== undefined && before.instanceId !== after?.instanceId ? "handoff" : "start";
}

export async function recordEnvScope(target: EnsureTarget, spec: ResolvedHostLaunchSpec): Promise<void> {
	const paths = createHostDaemonPaths({ socket: target.socket, agentDir: target.agentDir });
	await writeDaemonEnvKeys(paths, daemonEnvKeys(process.env, spec.env));
}
