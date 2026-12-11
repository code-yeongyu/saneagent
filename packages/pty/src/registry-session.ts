import type { SessionRegistrySession, TerminalSessionSignal } from "./registry-types.ts";

const DEFAULT_COMMAND = "bash";
export const DEFAULT_SIGNAL: TerminalSessionSignal = "SIGTERM";
/**
 * Escalation signal. On Windows there is no SIGKILL: Node maps any signal but 0
 * to TerminateProcess. The pipe fallback force-terminates verified descendants
 * by explicit PID, or signals only the owned child if no safe tree is available.
 */
export const FORCE_SIGNAL: TerminalSessionSignal = "SIGKILL";

export function sessionIdPrefix(command: string): string {
	const parts = command.split(/[\\/]/).filter(Boolean);
	const baseName = parts[parts.length - 1] ?? DEFAULT_COMMAND;
	// Strip a Windows executable extension first so `bash.exe` collapses to the same
	// `bash` prefix as POSIX `/bin/bash`; otherwise the `.exe` sanitizes to `_exe` and
	// session ids become `bash_exe_1`, breaking the cross-platform `bash_N` scheme.
	const withoutExt = baseName.replace(/\.(?:exe|com|bat|cmd|ps1)$/i, "");
	const prefix = withoutExt
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return prefix || "session";
}

export function isTerminalSessionExited(session: SessionRegistrySession): boolean {
	if (session.exited === true) return true;
	if (typeof session.isExited === "boolean") return session.isExited;
	if (typeof session.isExited === "function" && session.isExited()) return true;
	if (session.exitState?.status === "exited") return true;
	if (session.status === "exited" || session.status === "closed" || session.status === "stopped") return true;
	return session.exitResult !== undefined && session.exitResult !== null;
}

export async function stopTerminalSession(session: SessionRegistrySession): Promise<void> {
	// Call through `session` so class methods keep their `this` binding.
	if (session.stop) {
		await session.stop();
		return;
	}
	if (session.kill) {
		await session.kill(DEFAULT_SIGNAL);
		return;
	}
	if (session.signal) await session.signal(DEFAULT_SIGNAL);
}

/**
 * Deliver the forced signal to a session that outlived its stop grace. Returns
 * `false` when the session exposes no way to signal it, so callers can skip a
 * pointless forced-grace wait instead of hanging on an unkillable stub.
 */
export async function forceKillTerminalSession(session: SessionRegistrySession): Promise<boolean> {
	// Call through `session` so class methods keep their `this` binding.
	if (session.killTree) {
		await session.killTree(FORCE_SIGNAL);
		return true;
	}
	if (session.kill) {
		await session.kill(FORCE_SIGNAL);
		return true;
	}
	if (session.signal) {
		await session.signal(FORCE_SIGNAL);
		return true;
	}
	return false;
}

export async function waitForTerminalSessionExit(session: SessionRegistrySession, graceMs?: number): Promise<boolean> {
	if (isTerminalSessionExited(session)) return true;
	// Invoke via the session object (not a detached reference) so `this` is preserved.
	const wait = session.waitExit ? session.waitExit() : session.wait ? session.wait() : null;
	if (wait === null) return false;
	if (graceMs === undefined) {
		await wait;
		return isTerminalSessionExited(session);
	}
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		const exitSettled = await Promise.race([
			Promise.resolve(wait).then(() => true),
			new Promise<false>((resolve) => {
				graceTimer = setTimeout(() => resolve(false), graceMs);
			}),
		]);
		if (!exitSettled) {
			// The wait may still settle (or reject) long after we stopped caring.
			void Promise.resolve(wait).catch(() => {});
			return false;
		}
	} finally {
		if (graceTimer) clearTimeout(graceTimer);
	}
	return isTerminalSessionExited(session);
}
