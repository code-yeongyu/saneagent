import { readFileSync } from "node:fs";
import { parseSettingsJson } from "../../../settings-json.ts";
import { resolveSettingsSource } from "../../../settings-manager.ts";
import { SETTINGS_KEY } from "./constants.ts";

export type AntigravityResumeMode = "auto" | "off";
export type AntigravityAuthMethod = "gemini-api-key" | "agent-platform";
export const DEFAULT_ANTIGRAVITY_AUTH_METHOD: AntigravityAuthMethod = "gemini-api-key";

export interface AntigravityAcpSettings {
	readonly enabled?: boolean;
	readonly executablePath?: string;
	readonly resumeMode?: AntigravityResumeMode;
	readonly authMethod?: AntigravityAuthMethod;
	readonly invalidAuthMethod?: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResumeMode(value: unknown): AntigravityResumeMode | undefined {
	return value === "auto" || value === "off" ? value : undefined;
}

function parseAuthMethodField(value: unknown): Pick<AntigravityAcpSettings, "authMethod" | "invalidAuthMethod"> {
	if (value === undefined) return {};
	if (value === "gemini-api-key" || value === "agent-platform") return { authMethod: value };
	return { invalidAuthMethod: typeof value === "string" ? value : JSON.stringify(value) };
}

function parseBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function parseEnvironmentBoolean(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	switch (value.toLowerCase()) {
		case "1":
		case "true":
			return true;
		case "0":
		case "false":
			return false;
		default:
			return undefined;
	}
}

function parseNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parseAntigravityAcpSettings(value: unknown): AntigravityAcpSettings {
	if (!isRecord(value)) return {};
	const enabled = parseBoolean(value.enabled);
	const executablePath = parseNonEmptyString(value.executablePath);
	const resumeMode = parseResumeMode(value.resumeMode);
	const auth = parseAuthMethodField(value.authMethod);
	return {
		...(enabled !== undefined ? { enabled } : {}),
		...(executablePath !== undefined ? { executablePath } : {}),
		...(resumeMode !== undefined ? { resumeMode } : {}),
		...auth,
	};
}

function parseEnvironmentSettings(environment: Environment): AntigravityAcpSettings {
	const enabled = parseEnvironmentBoolean(environment.SENPI_ANTIGRAVITY_ACP_ENABLED);
	const executablePath = parseNonEmptyString(environment.SENPI_ANTIGRAVITY_ACP_EXECUTABLE);
	const resumeMode = parseResumeMode(environment.SENPI_ANTIGRAVITY_ACP_RESUME);
	const auth = parseAuthMethodField(environment.SENPI_ANTIGRAVITY_ACP_AUTH_METHOD);
	return {
		...(enabled !== undefined ? { enabled } : {}),
		...(executablePath !== undefined ? { executablePath } : {}),
		...(resumeMode !== undefined ? { resumeMode } : {}),
		...auth,
	};
}

/**
 * Read the active global settings file strictly from `agentDir`, honoring Senpi's
 * `settings.jsonc` over `settings.json` precedence without reading project settings.
 */
export function readGlobalSettingsRecord(agentDir: string): Record<string, unknown> | undefined {
	const source = resolveSettingsSource(agentDir, agentDir, "global");
	if (source === undefined) return undefined;
	try {
		return parseSettingsJson(readFileSync(source.path, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Load provider settings strictly from the user's global agent directory and environment.
 * Untrusted project directories must not enable the provider or override `executablePath`
 * (see senpi#6362).
 */
export function loadAntigravityAcpSettingsFromDisk(
	_cwd: string,
	agentDir: string,
	environment: Environment = process.env,
): AntigravityAcpSettings {
	const globalRecord = readGlobalSettingsRecord(agentDir);
	const globalSettings = globalRecord !== undefined ? parseAntigravityAcpSettings(globalRecord[SETTINGS_KEY]) : {};
	const envSettings = parseEnvironmentSettings(environment);
	const hasEnvAuth = envSettings.authMethod !== undefined || envSettings.invalidAuthMethod !== undefined;
	const merged: {
		enabled?: boolean;
		executablePath?: string;
		resumeMode?: AntigravityResumeMode;
		authMethod?: AntigravityAuthMethod;
		invalidAuthMethod?: string;
	} = {
		...globalSettings,
		...envSettings,
	};
	if (hasEnvAuth) {
		if (envSettings.authMethod !== undefined) delete merged.invalidAuthMethod;
		if (envSettings.invalidAuthMethod !== undefined) delete merged.authMethod;
	}
	return merged;
}
