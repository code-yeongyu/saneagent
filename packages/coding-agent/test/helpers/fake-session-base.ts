import type { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

/**
 * The members every hand-built fake `AgentSession` in these tests must carry, because the runtime reads them on
 * real paths: `settingsManager` on every permission-preset change and runtime replacement (#3420, #3476). Every
 * fake session spreads this first and adds only what its test needs, so the fakes cannot drift from what the
 * runtime reads.
 */
export function fakeSessionBase(options: { cwd: string; agentDir: string; sessionManager: SessionManager }) {
	return {
		sessionManager: options.sessionManager,
		// release_session and unload_session read the file of the session they act on from the session itself, never
		// from the host's record of the handle (senpi#6484). Read through the manager, as AgentSession's getter does.
		get sessionFile(): string | undefined {
			return options.sessionManager.getSessionFile();
		},
		settingsManager: SettingsManager.create(options.cwd, options.agentDir),
		agentDir: options.agentDir,
		// list_sessions publishes this row for every entry (#3576); a fake session has no tool child.
		toolChildRow: () => ({ state: "none" as const }),
		// AgentSessionRuntime.dispose() awaits this before releasing the session hold (#3576); a fake has no child.
		whenToolChildClosed: () => Promise.resolve(),
	};
}
