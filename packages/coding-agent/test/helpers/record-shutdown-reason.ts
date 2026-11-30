import { writeFileSync } from "node:fs";
import { hostShutdownReason } from "../../src/contracts/host-shutdown-reason.ts";

/** The env a supervisor fixture reads to act as an embedder: the file it writes the published shutdown reason to. */
export const SHUTDOWN_REASON_FILE_ENV = "SENPI_TEST_SHUTDOWN_REASON_FILE";

/**
 * senpi#7806: what an embedder's exit hook sees. Registered like an embedder registers it, on `exit`, and reads the
 * reason only through the public contract.
 */
export function recordShutdownReasonOnExit(env: NodeJS.ProcessEnv = process.env): void {
	const file = env[SHUTDOWN_REASON_FILE_ENV];
	if (file === undefined) return;
	process.on("exit", () => writeFileSync(file, JSON.stringify(hostShutdownReason() ?? null)));
}
