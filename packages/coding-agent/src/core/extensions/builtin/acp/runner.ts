import type { ExtensionContext } from "../../types.ts";
import type { AcpServerConfig } from "./config.ts";
import { AcpClient, AcpError, allowFirstPolicy, rejectPolicy, type AcpPromptOutcome } from "./protocol.ts";

export interface AcpTaskParams {
	readonly prompt: string;
	readonly server?: string;
	readonly timeout_ms?: number;
}

export interface AcpTaskResult {
	readonly text: string;
	readonly server: string;
	readonly stopReason: string;
	readonly promptTokens?: number;
	readonly completionTokens?: number;
	readonly totalTokens?: number;
}

/** Resolves the requested server or the first enabled one; throws a readable error when none match. */
export function resolveServer(servers: readonly AcpServerConfig[], requested: string | undefined): AcpServerConfig {
	const enabled = servers.filter((server) => server.enabled);
	if (requested === undefined) {
		const first = enabled[0];
		if (first === undefined) throw new Error("No enabled ACP server is configured");
		return first;
	}
	const found = enabled.find((server) => server.name === requested);
	if (found === undefined)
		throw new Error(
			`No enabled ACP server named "${requested}" (configured: ${enabled.map((s) => s.name).join(", ") || "none"})`,
		);
	return found;
}

/**
 * Runs one ACP turn: spawn the configured agent, open a session, send the
 * prompt, and return the collected message and usage. The child is always
 * reaped through the finally block, including on abort and timeout.
 */
export async function runAcpTask(
	params: AcpTaskParams,
	ctx: Pick<ExtensionContext, "cwd">,
	servers: readonly AcpServerConfig[],
	signal: AbortSignal | undefined,
): Promise<AcpTaskResult> {
	const server = resolveServer(servers, params.server);
	const client = new AcpClient({
		command: server.command,
		cwd: server.cwd ?? ctx.cwd,
		env: server.env === undefined ? undefined : { ...process.env, ...server.env },
		permissionPolicy: server.permission === "auto-approve" ? allowFirstPolicy : rejectPolicy,
	});
	let sessionId: string | undefined;
	let outcome: AcpPromptOutcome | undefined;
	try {
		await client.start();
		const session = await client.newSession(server.cwd ?? ctx.cwd);
		sessionId = session.sessionId;
		if (server.modeId !== undefined) client.setMode(sessionId, server.modeId);
		const timeoutMs = params.timeout_ms ?? server.timeoutMs;
		let onAbort: (() => void) | undefined;
		const abortPromise = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new AcpError("ACP task aborted", undefined));
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
		try {
			outcome = await Promise.race([client.prompt(sessionId, params.prompt, timeoutMs), abortPromise]);
		} finally {
			if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
		}
		return {
			text: outcome.content,
			server: server.name,
			stopReason: outcome.stopReason,
			promptTokens: outcome.usage.promptTokens,
			completionTokens: outcome.usage.completionTokens,
			totalTokens: outcome.usage.totalTokens,
		};
	} finally {
		if (sessionId !== undefined) client.cancel(sessionId, "client finished");
		await client.stop(sessionId);
	}
}
