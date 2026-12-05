/**
 * CLI routing contracts (senpi#7691): which argv a launcher must hand to the engine verb-first - the one-shot command
 * verbs, the package-manager verbs, the commands that answer help or discovery, and the prefixes dispatched before boot.
 */
/** @public package entry `@code-yeongyu/senpi/cli-routing`, read by an embedder (oh-my-openagent) */
export {
	CONFIG_COMMAND_ARGV,
	HOST_COMMAND_ARGV,
	isPackageCommandArgv,
	PACKAGE_COMMAND_ALIAS,
	PACKAGE_COMMANDS,
	SCHEDULE_COMMAND_ARGV,
} from "../cli/deferred-commands.ts";
/** @public package entry `@code-yeongyu/senpi/cli-routing`, read by an embedder (oh-my-openagent) */
export { isModelsDiscoverCommand } from "../cli/models-command.ts";
/** @public package entry `@code-yeongyu/senpi/cli-routing`, read by an embedder (oh-my-openagent) */
export { isAuthCommandHelp } from "../cli/auth-command.ts";
/** @public package entry `@code-yeongyu/senpi/cli-routing`, read by an embedder (oh-my-openagent) */
export {
	AGENT_DIR_DISPATCH_ARGV,
	ENTRY_DISPATCH_ARGV,
	KILL_GUARD_DISPATCH_ARGV,
	SESSION_OF_PID_DISPATCH_ARGV,
} from "../cli/entry-dispatch-argv.ts";
/** @public package entry `@code-yeongyu/senpi/cli-routing`, read by an embedder (oh-my-openagent) */
export type { PackageCommand } from "../package-manager-cli.ts";
