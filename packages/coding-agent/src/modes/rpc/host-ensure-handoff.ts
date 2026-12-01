/**
 * The generation handoffs an ensure performs: an upgrade it decided on, and the replacement of a generation whose child
 * stopped answering new connections (oh-my-openagent#14659). Both bring a successor up on the public socket and ask the
 * running generation to DRAIN, which ends no work (I1): its turns keep running and it exits through its idle path.
 * Split out of `host-ensure.ts`.
 */
import { getAgentDir } from "../../config.ts";
import type { HostDaemonPaths } from "./host-daemon-paths.ts";
import type { RegisteredHost } from "./host-daemon-registration.ts";
import { HostEnsureRefusedError, type HostProtocolInfo } from "./host-decision.ts";
import { appendStderr } from "./host-ensure-start.ts";
import type { EnsuredHost, EnsureHostOptions } from "./host-ensure-types.ts";
import { type HandoffHostOptions, handoffHostLocked } from "./host-handoff.ts";
import { holdProtocolInfo } from "./host-probe.ts";

export const EXISTING_HOST_PROBE_TIMEOUT_MS = 10_000;

/**
 * The upgrade, when the decision allows one: a new generation takes the socket and the running
 * host drains. A refused handoff ATTACHES - an upgrade that cannot happen must never become a stop.
 */
export async function upgradeGeneration(
	paths: HostDaemonPaths,
	socket: string,
	options: EnsureHostOptions,
	attachedPid: number,
): Promise<EnsuredHost> {
	const result = await handoffHostLocked(handoffRequest(socket, options));
	if (result.action === "handoff")
		return { pid: result.pid, socket, reused: false, release: await holdEnsured(socket) };
	await appendStderr(
		paths,
		`generation handoff refused: ${result.reason}${result.detail ? ` (${result.detail})` : ""}`,
	);
	return { pid: attachedPid, socket, reused: true, release: await holdEnsured(socket) };
}

/**
 * A generation whose supervisor answers `lifecycle: "unresponsive"` refuses every new request, so attaching to it is
 * never an answer: a successor takes the socket and the unresponsive generation drains, keeping every turn it holds.
 * Only the generation this endpoint's registration names is replaced; a refused replacement is a typed refusal.
 */
export async function replaceUnresponsiveGeneration(
	paths: HostDaemonPaths,
	socket: string,
	options: EnsureHostOptions,
	protocol: HostProtocolInfo,
	registered: RegisteredHost | undefined,
): Promise<EnsuredHost> {
	if (registered === undefined || registered.instanceId !== protocol.instanceId)
		throw new HostEnsureRefusedError(
			socket,
			"host_unresponsive",
			protocol,
			"no registration of this endpoint names the unresponsive generation, so it is not replaced",
		);
	const result = await handoffHostLocked(handoffRequest(socket, options));
	if (result.action === "handoff")
		return { pid: result.pid, socket, reused: false, release: await holdEnsured(socket) };
	const detail = `its replacement was refused: ${result.reason}${result.detail ? ` (${result.detail})` : ""}`;
	await appendStderr(paths, `unresponsive generation ${registered.instanceId} kept: ${detail}`);
	throw new HostEnsureRefusedError(socket, "host_unresponsive", protocol, detail);
}

function handoffRequest(socket: string, options: EnsureHostOptions): HandoffHostOptions {
	return {
		socket,
		agentDir: options.agentDir ?? getAgentDir(),
		hostArgs: options.hostArgs ?? [],
		presenterBootstrap: options.presenterBootstrap,
		mcpPresenterEnforcement: options.mcpPresenterEnforcement,
		...(options.env ? { env: options.env } : {}),
		...(options.policy ? { policy: options.policy } : {}),
		_test: {
			...(options._test?.launch ? { launch: options._test.launch } : {}),
			...(options._test?.readinessTimeoutMs ? { readinessTimeoutMs: options._test.readinessTimeoutMs } : {}),
		},
	};
}

/** The attach hold for a host another step already proved ready (a handoff successor, a refused handoff). */
async function holdEnsured(socket: string): Promise<() => void> {
	const held = await holdProtocolInfo(socket, EXISTING_HOST_PROBE_TIMEOUT_MS);
	if (!held) throw new Error(`RPC socket host at ${socket} stopped answering before this ensure could hold it`);
	if (held.info.lifecycle === "stopping" || held.info.lifecycle === "unresponsive") {
		held.hold.release();
		throw new HostEnsureRefusedError(
			socket,
			held.info.lifecycle === "stopping" ? "host_stopping" : "host_unresponsive",
			held.info,
		);
	}
	return held.hold.release;
}
