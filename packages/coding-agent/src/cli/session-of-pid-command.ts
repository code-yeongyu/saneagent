import { APP_NAME } from "../config.ts";
import { sessionOfPid } from "../engine/session-of-pid.ts";
import { exitAfterOutput } from "./print-then-exit.ts";
import { SESSION_OF_PID_DISPATCH_ARGV } from "./entry-dispatch-argv.ts";

/**
 * `session-of-pid <pid> --json` (senpi#6972): which session spawned `pid`, from the kernel's ancestry and the spawning
 * engine's records under this agent directory, never from an environment. One version-1 JSON record; exit 0 when
 * the pid is attested, 1 when it is not, 2 on invalid arguments. A metadata command: it starts no host and writes
 * nothing.
 */
export async function dispatchSessionOfPidCommand(args: readonly string[]): Promise<void> {
	if (args[0] !== SESSION_OF_PID_DISPATCH_ARGV[0]) return;
	const result = args.length === 3 && args[2] === "--json" ? await sessionOfPid({ pid: Number(args[1]) }) : undefined;
	if (result === undefined || result.kind === "error") {
		await exitAfterOutput(
			`${JSON.stringify({
				version: 1,
				ok: false,
				code: "invalid_arguments",
				message: `Usage: ${APP_NAME} session-of-pid <pid> --json`,
			})}\n`,
			2,
		);
		return;
	}
	const answer = result.value;
	await exitAfterOutput(`${JSON.stringify({ version: 1, ok: true, ...answer })}\n`, answer.attested ? 0 : 1);
}
