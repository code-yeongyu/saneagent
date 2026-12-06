import {
	accessSync,
	constants,
	lstatSync,
	readlinkSync,
	mkdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { AcpServerConfig } from "../acp/config.ts";

/** Names a `vibe-acp` executable when PATH lookup is not wanted. */
export const MISTRAL_VIBE_ACP_BIN_ENV = "MISTRAL_VIBE_ACP_BIN";
/** The login store `vibe --setup` writes, relative to the Vibe home it ran under. */
export const VIBE_CREDENTIAL_FILE = ".env";

export class VibeAcpNotInstalledError extends Error {
	constructor() {
		super(
			`mistral-sub: vibe-acp is not installed: nothing named vibe-acp can run from PATH and ${MISTRAL_VIBE_ACP_BIN_ENV} is unset. ` +
				"Install Mistral's Vibe CLI (https://github.com/mistralai/mistral-vibe), run `vibe --setup`, or point " +
				`${MISTRAL_VIBE_ACP_BIN_ENV} at the vibe-acp executable.`,
		);
		this.name = "VibeAcpNotInstalledError";
	}
}

export interface VibeAcpLookup {
	readonly env: (name: string) => string | undefined | Promise<string | undefined>;
	/** Whether `path` names a program that can be run. */
	readonly isExecutableFile: (path: string) => boolean | Promise<boolean>;
	readonly platform?: NodeJS.Platform;
}

export function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Where `vibe-acp` is: the `MISTRAL_VIBE_ACP_BIN` override, taken as given so a wrong path fails at
 * spawn with its name, else the first `vibe-acp` on PATH (`vibe-acp.exe` first on Windows, where the
 * installer ships an `.exe`). Undefined when neither names one.
 */
export async function resolveVibeAcp(deps: VibeAcpLookup): Promise<string | undefined> {
	const override = (await deps.env(MISTRAL_VIBE_ACP_BIN_ENV))?.trim();
	if (override !== undefined && override.length > 0) return override;
	const names = (deps.platform ?? process.platform) === "win32" ? ["vibe-acp.exe", "vibe-acp"] : ["vibe-acp"];
	const searchPath = await deps.env("PATH");
	if (searchPath === undefined) return undefined;
	for (const directory of searchPath.split(delimiter)) {
		if (directory.length === 0) continue;
		for (const name of names) {
			const candidate = join(directory, name);
			if (await deps.isExecutableFile(candidate)) return candidate;
		}
	}
	return undefined;
}

/** The Vibe home of one model: `<agent-dir>/mistral-sub/<model-id>`, the id URI-encoded into one path segment. */
export function vibeHomeFor(agentDir: string, modelId: string): string {
	return join(agentDir, "mistral-sub", encodeURIComponent(modelId));
}

/**
 * The `config.toml` of a model's home. Vibe persists the model a session pins into its home's
 * `active_model`, so concurrent sessions on one home would overwrite each other's pin (and the
 * user's own `vibe` would come up on whatever senpi pinned last): each model gets its own home,
 * pinned from the start. Every Vibe tool is disabled: the host runs every tool from the
 * `TOOL_CALL` lines of the reply, and a Vibe tool that ran would bypass the host's permissions.
 */
export function vibeConfigToml(modelId: string): string {
	const quoted = `"${modelId.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
	return `active_model = ${quoted}\ndisabled_tools = ["*"]\n`;
}

/** `<VIBE_HOME>/.env` of the environment, else `~/.vibe/.env`: where `vibe --setup` left the login. */
export function vibeCredentialStore(env: (name: string) => string | undefined, home: string = homedir()): string {
	const vibeHome = env("VIBE_HOME")?.trim();
	return vibeHome !== undefined && vibeHome.length > 0
		? resolve(vibeHome, VIBE_CREDENTIAL_FILE)
		: join(home, ".vibe", VIBE_CREDENTIAL_FILE);
}

/**
 * Makes `home` a Vibe home for one model: the directory (owner-only, as Vibe keeps it), its
 * `config.toml` rewritten only when it differs, and, when `credentialStore` is given, a `.env`
 * symlink to it. The link, never a copy, keeps the login in Vibe's own store: a re-run of
 * `vibe --setup` stays authoritative and senpi never holds the key.
 */
export function ensureVibeHome(home: string, configToml: string, credentialStore: string | undefined): void {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const configPath = join(home, "config.toml");
	if (!entryExists(configPath) || readFileSync(configPath, "utf8") !== configToml) {
		writeFileSync(configPath, configToml, { mode: 0o600 });
	}
	const linkPath = join(home, VIBE_CREDENTIAL_FILE);
	// Never silently reuse another account or overwrite a user-owned login file.
	if (entryExists(linkPath)) {
		if (
			credentialStore !== undefined &&
			lstatSync(linkPath).isSymbolicLink() &&
			resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(credentialStore)
		)
			return;
		throw new Error(
			"mistral-sub: this model home contains a different Vibe login; use a separate agent directory for the selected profile.",
		);
	}
	if (credentialStore === undefined || !entryExists(credentialStore)) return;
	try {
		symlinkSync(resolve(credentialStore), linkPath);
	} catch (error) {
		throw new Error(
			`mistral-sub: could not link the Vibe login store ${credentialStore} into ${home} (${errorMessage(error)}). ` +
				"Set MISTRAL_API_KEY in the environment instead.",
			{ cause: error },
		);
	}
}

/** `lstat`, so a dangling symlink counts as an entry rather than as free space to link into. */
function entryExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * The ACP server of one model: `vibe-acp` under that model's home. Global scope gives the child
 * the safe base environment (PATH, HOME, locale, temp) plus this env. `MISTRAL_API_KEY` is
 * forwarded when the environment holds it: Vibe lets an explicit process value win over `.env`.
 * Permission requests are refused: with every Vibe tool disabled, one would be a tool the host
 * did not sanction.
 */
export function vibeServer(
	input: { bin: string; home: string; modelId: string; apiKey?: string },
	env?: (name: string) => string | undefined,
): AcpServerConfig {
	// Vibe's Linux keyring needs the desktop session bus. This is an explicit
	// exception for this builtin, not part of ACP's shared safe base environment.
	const sessionEnv: Record<string, string> = {};
	if (process.platform === "linux") {
		for (const name of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
			const value = env?.(name);
			if (value !== undefined) sessionEnv[name] = value;
		}
	}
	return {
		name: `mistral-sub:${input.modelId}`,
		scope: "global",
		command: [input.bin],
		env: {
			...sessionEnv,
			VIBE_HOME: input.home,
			...(input.apiKey === undefined ? {} : { MISTRAL_API_KEY: input.apiKey }),
		},
		permission: "reject",
		enabled: true,
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
