/**
 * Engine-only environment: names an embedding app hands the engine (its extensions) and no child the agent can reach
 * (a shell, a PTY session, an eval kernel, the tool child) may inherit, such as a socket whose peers are admitted by
 * pid. The launch lists them, comma-separated, in `<BRAND>_ENGINE_ONLY_ENV` (`OMO_ENGINE_ONLY_ENV`,
 * `SENPI_ENGINE_ONLY_ENV`); the list variables themselves are engine-only too.
 *
 * Deleting a name from `process.env` cannot do this: under Bun a `delete` does not unsetenv, so every spawned child
 * still inherits it, and a native PTY backend builds its child from the real process environment. Each withheld name
 * is therefore set to `undefined` in the child environment: `child_process`, `Bun.spawn` and the PTY backends all read
 * an `undefined` entry as "unset", including over an inherited value.
 */
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { childEnvironmentOf } from "../modes/rpc/host-identity-env.ts";
import { brandEnvNames, envValue } from "./brand.ts";

const ENGINE_ONLY_ENV_SUFFIX = "ENGINE_ONLY_ENV";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function listedEngineOnlyNames(env: Readonly<Record<string, string | undefined>>): readonly string[] {
	return (envValue(ENGINE_ONLY_ENV_SUFFIX, { ...env }) ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter((name) => ENV_NAME.test(name));
}

/** The names `env` declares engine-only: every valid entry of the list, plus the list variable names themselves. */
export function engineOnlyEnvNames(env: Readonly<Record<string, string | undefined>>): readonly string[] {
	return [...new Set([...brandEnvNames(ENGINE_ONLY_ENV_SUFFIX), ...listedEngineOnlyNames(env)])];
}

interface EngineOnlyEnv {
	names(): readonly string[];
	/** Whether the launch listed at least one valid name. */
	active(): boolean;
}

/**
 * Read once, when the first engine copy loads, and shared by every copy: an extension that edits `process.env` later
 * can neither shorten the list nor drop the list variable to let a name through.
 */
const captured = realmRegistry(
	"@code-yeongyu/senpi/engine-only-env/v1",
	(): EngineOnlyEnv => {
		const names = Object.freeze(engineOnlyEnvNames(process.env));
		const active = listedEngineOnlyNames(process.env).length > 0;
		return { names: () => names, active: () => active };
	},
	(value): value is EngineOnlyEnv => hasFunctions(value, ["names", "active"]),
);

/**
 * Whether this engine withholds any launch-listed name. The engine's own launch environment still holds them, so code
 * running inside the engine process (an in-process eval kernel reading `/proc/self/environ`, say) can read them; such
 * runtimes must move to a child process while this is true.
 */
export function engineOnlyEnvActive(): boolean {
	return captured.active();
}

/** `env` with every name in `names` set to `undefined` (unset); matched case-insensitively on win32. */
export function withoutEngineOnlyEnv(
	env: Readonly<Record<string, string | undefined>>,
	names: readonly string[],
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const keyOf = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
	const withheld = new Set(names.map(keyOf));
	const result: NodeJS.ProcessEnv = { ...env };
	for (const name of Object.keys(result)) if (withheld.has(keyOf(name))) result[name] = undefined;
	for (const name of names) result[name] = undefined;
	return result;
}

/**
 * The environment for a child this engine starts for the agent: {@link childEnvironmentOf} (no RPC host hand-off)
 * with the launch's engine-only names withheld. Every agent-reachable child env is built here; a child that is the
 * engine itself (the RPC client's stdio host) uses `childEnvironmentOf` alone.
 */
export function agentChildEnvironmentOf(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	return withoutEngineOnlyEnv(childEnvironmentOf(env, platform), captured.names(), platform);
}
