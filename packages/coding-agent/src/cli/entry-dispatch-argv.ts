/**
 * The argv prefixes `cli.ts` dispatches before the engine boots. A launcher hands these to the engine verb-first, so
 * they are public as data (`@code-yeongyu/senpi/cli-routing`, senpi#7691); each command module matches its own prefix.
 */
export const KILL_GUARD_DISPATCH_ARGV = ["__kill-guard"] as const;
export const AGENT_DIR_DISPATCH_ARGV = ["config", "agent-dir"] as const;
export const SESSION_OF_PID_DISPATCH_ARGV = ["session-of-pid"] as const;

export const ENTRY_DISPATCH_ARGV: readonly (readonly string[])[] = [
	KILL_GUARD_DISPATCH_ARGV,
	AGENT_DIR_DISPATCH_ARGV,
	SESSION_OF_PID_DISPATCH_ARGV,
];
