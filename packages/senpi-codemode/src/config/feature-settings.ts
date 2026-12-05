import type { Static } from "typebox";
import { Type } from "typebox";
import { engineOnlyEnvActive } from "@code-yeongyu/senpi";
import { runtimeNameOf } from "../kernels/js/runtime-name.ts";

type Environment = Readonly<Record<string, string | undefined>>;

const JS_ISOLATION_ENVIRONMENT_FLAG = "SENPI_CODEMODE_JS_ISOLATION";
const SANDBOX_MEMORY_ENVIRONMENT_FLAG = "SENPI_CODEMODE_SANDBOX_MEMORY_MB";

export const featureSettingsProperties = {
	environments: Type.Optional(
		Type.Object(
			{
				managedRoot: Type.Optional(Type.String({ minLength: 1 })),
				autoProvision: Type.Optional(Type.Boolean()),
				js: Type.Optional(
					Type.Object(
						{ installer: Type.Union([Type.Literal("auto"), Type.Literal("bun"), Type.Literal("npm")]) },
						{ additionalProperties: false },
					),
				),
				py: Type.Optional(Type.Object({ installer: Type.Literal("pip") }, { additionalProperties: false })),
			},
			{ additionalProperties: false },
		),
	),
	isolation: Type.Optional(
		Type.Object(
			{ js: Type.Optional(Type.Union([Type.Literal("worker"), Type.Literal("process")])) },
			{ additionalProperties: false },
		),
	),
	sandbox: Type.Optional(
		Type.Object(
			{
				enabled: Type.Optional(Type.Boolean()),
				memoryMb: Type.Optional(Type.Integer({ minimum: 1 })),
				timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
			},
			{ additionalProperties: false },
		),
	),
	prompt: Type.Optional(
		Type.Object({ advertiseHelpers: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
	),
	kernelTools: Type.Optional(Type.Object({ enabled: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
	jsCells: Type.Optional(
		Type.Object(
			{ typescript: Type.Optional(Type.Boolean()), scope: Type.Optional(Type.Boolean()) },
			{ additionalProperties: false },
		),
	),
};

const featureSettingsSchema = Type.Object(featureSettingsProperties);

export type CodemodeFeatureSettings = Static<typeof featureSettingsSchema>;

export type JsIsolation = "worker" | "process";

/** The host as the JavaScript kernel's default isolation sees it: what its own executable is, and on which platform. */
export interface JsIsolationHost {
	/** "bun" or "node" when the host's executable is that runtime; undefined for a compiled binary. */
	readonly executable: "bun" | "node" | undefined;
	readonly platform: NodeJS.Platform;
	/** The engine withholds launch-listed names (`<BRAND>_ENGINE_ONLY_ENV`) from the children it starts. */
	readonly engineOnlyEnv?: boolean;
}

export function currentJsIsolationHost(
	execPath: string = process.execPath,
	platform: NodeJS.Platform = process.platform,
): JsIsolationHost {
	return { executable: runtimeNameOf(execPath), platform, engineOnlyEnv: engineOnlyEnvActive() };
}

/**
 * Without a setting, a POSIX host whose executable is bun runs the kernel in its own process: a Bun 1.4.4 Worker thread
 * can corrupt the JavaScriptCore heap and take the whole host down with it (SIGBUS/SIGTRAP on macOS, the open upstream
 * class behind omo#12369), and a kernel process cannot. A Node.js host keeps the worker thread, and so does a compiled
 * binary: its executable cannot run process-entry.js, so process mode there needs a bun or node on PATH, which only an
 * explicit setting asks for. A Windows bun host keeps the worker thread too: the crash evidence is macOS, and the
 * process kernel's Windows channel (no libc, cell output shares the frame channel) has no CI coverage, so there the
 * mode stays opt-in.
 */
export function defaultJsIsolation(host: JsIsolationHost): JsIsolation {
	return host.executable === "bun" && host.platform !== "win32" ? "process" : "worker";
}

export interface ResolvedSandbox {
	readonly enabled: boolean;
	readonly memoryMb: number;
	readonly timeoutSeconds: number;
}

export interface ResolvedEnvironments {
	readonly managedRoot?: string;
	readonly autoProvision: boolean;
	readonly jsInstaller: "auto" | "bun" | "npm";
	readonly pyInstaller: "pip";
}

export function pickFeatureSettings(input: CodemodeFeatureSettings): CodemodeFeatureSettings {
	return {
		...(input.environments === undefined ? {} : { environments: input.environments }),
		...(input.isolation === undefined ? {} : { isolation: input.isolation }),
		...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
		...(input.prompt === undefined ? {} : { prompt: input.prompt }),
		...(input.kernelTools === undefined ? {} : { kernelTools: input.kernelTools }),
		...(input.jsCells === undefined ? {} : { jsCells: input.jsCells }),
	};
}

/**
 * The environment wins over the file, the file over the host default; an unknown value is ignored. An engine that
 * withholds engine-only names always runs the kernel in its own process: a worker or inline kernel shares the engine's
 * process, whose launch environment (`/proc/self/environ`) still holds those names whatever its `process.env` view says.
 */
export function resolveJsIsolation(
	settings: CodemodeFeatureSettings,
	env: Environment = process.env,
	host: JsIsolationHost = currentJsIsolationHost(),
): JsIsolation {
	if (host.engineOnlyEnv === true) return "process";
	const fromEnv = env[JS_ISOLATION_ENVIRONMENT_FLAG];
	if (fromEnv === "worker" || fromEnv === "process") return fromEnv;
	return settings.isolation?.js ?? defaultJsIsolation(host);
}

/** Off by default; the environment's memory cap wins over the file when it is a positive integer. */
export function resolveSandbox(settings: CodemodeFeatureSettings, env: Environment = process.env): ResolvedSandbox {
	const fromEnv = Number.parseInt(env[SANDBOX_MEMORY_ENVIRONMENT_FLAG] ?? "", 10);
	return {
		enabled: settings.sandbox?.enabled ?? false,
		memoryMb: Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : (settings.sandbox?.memoryMb ?? 64),
		timeoutSeconds: settings.sandbox?.timeoutSeconds ?? 300,
	};
}

export function resolveEnvironments(settings: CodemodeFeatureSettings): ResolvedEnvironments {
	const environments = settings.environments;
	return {
		...(environments?.managedRoot === undefined ? {} : { managedRoot: environments.managedRoot }),
		autoProvision: environments?.autoProvision ?? true,
		jsInstaller: environments?.js?.installer ?? "auto",
		pyInstaller: environments?.py?.installer ?? "pip",
	};
}

export function resolveAdvertiseHelpers(settings: CodemodeFeatureSettings): boolean {
	return settings.prompt?.advertiseHelpers ?? false;
}

export function resolveKernelToolsEnabled(settings: CodemodeFeatureSettings): boolean {
	return settings.kernelTools?.enabled ?? true;
}

export interface ResolvedJsCells {
	/** Run JS cells written in TypeScript with their types erased; the prompt says so. */
	readonly typescript: boolean;
	/** Install the `scope()` helper for `await using` cleanup; the prompt documents it. */
	readonly scope: boolean;
}

/** Both off by default, so the kernel, its globals and the default eval prompt stay as they were. */
export function resolveJsCells(settings: CodemodeFeatureSettings): ResolvedJsCells {
	return { typescript: settings.jsCells?.typescript ?? false, scope: settings.jsCells?.scope ?? false };
}
