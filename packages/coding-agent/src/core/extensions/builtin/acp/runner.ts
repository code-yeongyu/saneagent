import type { ExtensionContext } from "../../types.ts";
import { childEnvFor, type AcpServerConfig } from "./config.ts";
import {
	AcpClient,
	AcpError,
	type AcpSettlementOptions,
	type AcpSessionUpdate,
	AcpTimeoutError,
	allowFirstPolicy,
	rejectPolicy,
} from "./protocol.ts";

/** One `session/set_config_option` applied to the new session before its prompt. */
export interface AcpConfigOption {
	readonly configId: string;
	readonly value: string | boolean;
}

export interface AcpTaskParams {
	readonly prompt: string;
	readonly server?: string;
	/** Config options for the session the runner opens, applied in order; an option the agent refuses fails the task. */
	readonly configOptions?: readonly AcpConfigOption[];
	readonly timeout_ms?: number;
}

export interface AcpTaskResult {
	readonly text: string;
	readonly server: string;
	readonly stopReason: string;
	readonly used?: number;
	readonly size?: number;
	readonly promptTokens?: number;
	readonly completionTokens?: number;
	readonly totalTokens?: number;
}

/**
 * Resolves the requested server or the first enabled one; throws a readable error when none match.
 * Config problems ride along so every resolution failure names its cause.
 */
export function resolveServer(
	servers: readonly AcpServerConfig[],
	requested: string | undefined,
	configProblems?: readonly string[],
): AcpServerConfig {
	const hint =
		configProblems === undefined || configProblems.length === 0
			? ""
			: ` Config problems: ${configProblems.join("; ")}`;
	const enabled = servers.filter((server) => server.enabled);
	if (requested === undefined) {
		const first = enabled[0];
		if (first === undefined) throw new Error(`No enabled ACP server is configured.${hint}`);
		return first;
	}
	const found = enabled.find((server) => server.name === requested);
	if (found === undefined)
		throw new Error(
			`No enabled ACP server named "${requested}" (configured: ${enabled.map((s) => s.name).join(", ") || "none"})${hint}`,
		);
	return found;
}

/**
 * Runs one ACP turn: spawn the configured agent, open a session, send the
 * prompt, and return the collected message and usage. Abort is armed before
 * the first spawn, so a cancel during the handshake rejects promptly. The
 * child is always reaped through the finally block, including on abort and timeout.
 * `onUpdate`, when given, receives the agent's `session/update` notifications while the
 * prompt is pending, so a caller can show the turn as it happens. `timeout_ms` (else the server's
 * `timeoutMs`) is one deadline for the whole task: initialize, session, config options, prompt
 * and cleanup all count against it, and at the deadline the child is killed.
 */
export async function runAcpTask(
	params: AcpTaskParams,
	ctx: Pick<ExtensionContext, "cwd">,
	servers: readonly AcpServerConfig[],
	signal: AbortSignal | undefined,
	configProblems?: readonly string[],
	onUpdate?: (update: AcpSessionUpdate) => void,
	settlement?: AcpSettlementOptions,
): Promise<AcpTaskResult> {
	if (signal?.aborted) throw new AcpError("ACP task aborted", undefined);
	const server = resolveServer(servers, params.server, configProblems);
	const client = new AcpClient({
		command: server.command,
		cwd: server.cwd ?? ctx.cwd,
		env: childEnvFor(server),
		permissionPolicy: server.permission === "auto-approve" ? allowFirstPolicy : rejectPolicy,
		settlement,
	});
	let sessionId: string | undefined;
	let onAbort: (() => void) | undefined;
	// Armed before the first spawn: a cancel during initialize or session/new must not wait
	// for the handshake timeouts while the agent process keeps running.
	const abortPromise = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(new AcpError("ACP task aborted", undefined));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	const timeoutMs = params.timeout_ms ?? server.timeoutMs;
	const deadline = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timeoutError: AcpTimeoutError | undefined;
	let result: AcpTaskResult;
	const deadlinePromise = new Promise<never>((_resolve, reject) => {
		if (timeoutMs === undefined || settlement !== undefined) return;
		timer = setTimeout(() => {
			timeoutError = new AcpTimeoutError("ACP task", timeoutMs);
			deadline.abort();
			reject(timeoutError);
		}, timeoutMs);
	});
	try {
		await Promise.race([client.start(), abortPromise, deadlinePromise]);
		const session = await Promise.race([client.newSession(server.cwd ?? ctx.cwd), abortPromise, deadlinePromise]);
		sessionId = session.sessionId;
		if (server.modeId !== undefined) client.setMode(sessionId, server.modeId);
		for (const option of params.configOptions ?? []) {
			await Promise.race([
				client.setConfigOption(sessionId, option.configId, option.value),
				abortPromise,
				deadlinePromise,
			]);
		}
		const outcome = await Promise.race([
			client.prompt(sessionId, params.prompt, timeoutMs, onUpdate),
			abortPromise,
			deadlinePromise,
		]);
		result = {
			text: outcome.content,
			server: server.name,
			stopReason: outcome.stopReason,
			used: outcome.usage.used,
			size: outcome.usage.size,
			promptTokens: outcome.usage.promptTokens,
			completionTokens: outcome.usage.completionTokens,
			totalTokens: outcome.usage.totalTokens,
		};
	} finally {
		const cleanupSignal = signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]);
		try {
			await client.stop(sessionId, cleanupSignal);
		} finally {
			if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
			clearTimeout(timer);
		}
	}
	if (timeoutError !== undefined) throw timeoutError;
	if (signal?.aborted) throw new AcpError("ACP task aborted", undefined);
	return result;
}
