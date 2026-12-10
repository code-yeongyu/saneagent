import { getAgentDir } from "../config.ts";
import { savedProjectTrusted } from "./project-executable-settings.ts";

const sessionTrust = new Map<string, () => boolean>();
let launchProjectTrustOverride: boolean | undefined;

/** The process's `--approve` / `--no-approve`, for readers that run outside any session. */
export function setLaunchProjectTrustOverride(value: boolean | undefined): void {
	launchProjectTrustOverride = value;
}

/** A session's decided-trust reader, looked up by session id; returns the unregister function. */
export function registerSessionProjectTrust(sessionId: string, read: () => boolean): () => void {
	sessionTrust.set(sessionId, read);
	return () => {
		if (sessionTrust.get(sessionId) === read) sessionTrust.delete(sessionId);
	};
}

export interface ProjectTrustLookup {
	readonly sessionId?: string | undefined;
	readonly cwd: string;
	readonly agentDir?: string | undefined;
}

/**
 * The decided project trust a reader of project content may act on: the session's own decision when the reader runs
 * for a known session; otherwise the launch flag, then the saved decision in that agent dir. Never trusted by default.
 */
export function projectTrustFor(lookup: ProjectTrustLookup): boolean {
	const read = lookup.sessionId === undefined ? undefined : sessionTrust.get(lookup.sessionId);
	if (read !== undefined) return read();
	return launchProjectTrustOverride ?? savedProjectTrusted(lookup.cwd, lookup.agentDir ?? getAgentDir());
}
