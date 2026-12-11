/**
 * Fixture for test/suite/no-sync-callers-in-session-path.test.ts: a new caller of a function that already reads the
 * trust store synchronously. It writes no sync call of its own, so only the caller audit can see it.
 */
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";

export function fixtureTrustRead(agentDir: string, cwd: string): boolean {
	return new ProjectTrustStore(agentDir).getNearestEntry(cwd)?.decision === true;
}
