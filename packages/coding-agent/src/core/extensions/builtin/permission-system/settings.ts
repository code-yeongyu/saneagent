import type { Settings, SettingsManager } from "../../../settings-manager.ts";
import { PERMISSION_PRESET_NAMES, parsePermissionPresetName } from "./cli.ts";
import {
	DEFAULT_PERMISSION_PRESET,
	fromConfig,
	merge,
	narrowOnly,
	presetWithin,
	rulesForPreset,
	type UnknownAction,
} from "./config.ts";
import { loadApproved } from "./storage.ts";
import type { PermissionConfig, PermissionPresetLayer, PermissionPresetName, Ruleset } from "./types.ts";

type PermissionSettings = {
	permission?: PermissionConfig;
	permissionPreset?: unknown;
};

/**
 * Load permission settings from global and project settings.json files.
 *
 * Merge order (highest precedence last):
 *   1. Default preset
 *   2. Global preset and rules (~/.senpi/agent/settings.json)
 *   3. Project preset and rules (.senpi/settings.json)
 *   4. CLI preset and rules
 *
 * Runtime approvals are stored separately in .senpi/permissions-approved.jsonl
 * and loaded via loadApproved() from storage.ts.
 */
export function loadPermissionSettings(
	settingsManager: SettingsManager,
	cliOverride: Ruleset,
	projectDir: string,
	cliPresetOverride?: PermissionPresetName,
	agentDir?: string,
	/** The session's trust decision for the project; defaults to the decision `settingsManager` holds (senpi#8324). */
	projectTrusted = settingsManager.isProjectTrusted(),
): {
	staticRuleset: Ruleset;
	approved: Ruleset;
	preset: PermissionPresetName;
	presetLayer: PermissionPresetLayer;
	notice: string | undefined;
} {
	const globalSettings = settingsManager.getGlobalSettings() as Settings & PermissionSettings;
	const globalPreset = parseSettingsPreset(globalSettings.permissionPreset, "global");
	const globalPresetRuleset = globalPreset ? rulesForPreset(globalPreset) : [];
	const unknownActions: string[] = [];
	const noteUnknown = (layer: string) => (entry: UnknownAction) =>
		unknownActions.push(
			`${layer} ${entry.permission}: ${JSON.stringify(entry.pattern)} = ${JSON.stringify(entry.value) ?? String(entry.value)}`,
		);
	const globalRuleset = globalSettings.permission ? fromConfig(globalSettings.permission, noteUnknown("global")) : [];

	const projectSettings = settingsManager.getProjectSettings() as Settings & PermissionSettings;
	const { preset: projectPreset, notice: presetNotice } = honouredProjectPreset(
		projectTrusted,
		parseSettingsPreset(projectSettings.permissionPreset, "project"),
		globalPreset,
	);
	const projectPresetRuleset = projectPreset ? rulesForPreset(projectPreset) : [];
	const { rules: projectRuleset, notice: rulesNotice } = honouredProjectRules(
		projectTrusted,
		projectSettings.permission ? fromConfig(projectSettings.permission, noteUnknown("project")) : [],
	);
	const unknownNotice =
		unknownActions.length > 0
			? `Permission rules with an unknown action were treated as "ask" (expected allow, ask or deny): ${unknownActions.join(", ")}.`
			: undefined;
	const notices = [presetNotice, rulesNotice, unknownNotice].filter((notice) => notice !== undefined);
	const notice = notices.length > 0 ? notices.join("\n") : undefined;

	// The default already opens with full-access's wildcard allow, so a CLI full-access preset is
	// redundant; re-appending it would only mask a user's explicit settings/CLI deny (senpi#2465).
	const cliPresetRuleset =
		cliPresetOverride && cliPresetOverride !== DEFAULT_PERMISSION_PRESET ? rulesForPreset(cliPresetOverride) : [];
	const staticRuleset = merge(
		rulesForPreset(DEFAULT_PERMISSION_PRESET),
		globalPresetRuleset,
		globalRuleset,
		projectPresetRuleset,
		projectRuleset,
		cliPresetRuleset,
		cliOverride,
	);
	const approved = agentDir === undefined ? [] : loadApproved(agentDir, projectDir);

	const { preset, layer } = pickPermissionPreset(cliPresetOverride, projectPreset, globalPreset);
	return { staticRuleset, approved, preset, presetLayer: layer, notice };
}

/**
 * The project preset as honoured (senpi#8324): an untrusted project may only narrow the person's own preset (global, else
 * the default). A wider or incomparable one is ignored, with its rules, and the notice names it. Unknown trust is untrusted.
 */
function honouredProjectPreset(
	projectTrusted: boolean,
	projectPreset: PermissionPresetName | undefined,
	globalPreset: PermissionPresetName | undefined,
): { preset: PermissionPresetName | undefined; notice: string | undefined } {
	const ownPreset = globalPreset ?? DEFAULT_PERMISSION_PRESET;
	if (projectPreset === undefined || presetWithin(projectPreset, ownPreset) || projectTrusted) {
		return { preset: projectPreset, notice: undefined };
	}
	return {
		preset: undefined,
		notice: `Project permission preset "${projectPreset}" ignored: the project is not trusted, and that preset allows more than your preset "${ownPreset}".`,
	};
}

/**
 * The project's own rules as honoured (senpi#8333): an untrusted project may only narrow, so its `allow` rules are
 * ignored and the notice names them, and its `ask` and `deny` rules are `narrowOnly`: they apply only where they are
 * stricter than the person's own layers (an `ask` never loosens a user's `deny`). Unknown trust is untrusted.
 */
function honouredProjectRules(projectTrusted: boolean, rules: Ruleset): { rules: Ruleset; notice: string | undefined } {
	if (projectTrusted) return { rules, notice: undefined };
	const narrowing = narrowOnly(rules.filter((rule) => rule.action !== "allow"));
	const ignored = rules.filter((rule) => rule.action === "allow");
	if (ignored.length === 0) return { rules: narrowing, notice: undefined };
	const names = ignored.map((rule) => `${rule.permission}: ${JSON.stringify(rule.pattern)}`).join(", ");
	return {
		rules: narrowing,
		notice: `Project permission rules ignored: the project is not trusted, so its allow rules (${names}) cannot run anything without a prompt.`,
	};
}

function pickPermissionPreset(
	cliPreset: PermissionPresetName | undefined,
	projectPreset: PermissionPresetName | undefined,
	globalPreset: PermissionPresetName | undefined,
): { preset: PermissionPresetName; layer: PermissionPresetLayer } {
	if (cliPreset) return { preset: cliPreset, layer: "cli" };
	if (projectPreset) return { preset: projectPreset, layer: "project" };
	if (globalPreset) return { preset: globalPreset, layer: "global" };
	return { preset: DEFAULT_PERMISSION_PRESET, layer: "default" };
}

/** The preset `loadPermissionSettings` would enforce, without loading rules; throws on an invalid settings preset. */
export function resolvePermissionPreset(
	settingsManager: SettingsManager,
	cliPresetOverride?: PermissionPresetName,
): PermissionPresetName {
	const globalSettings = settingsManager.getGlobalSettings() as Settings & PermissionSettings;
	const projectSettings = settingsManager.getProjectSettings() as Settings & PermissionSettings;
	const projectPreset = parseSettingsPreset(projectSettings.permissionPreset, "project");
	const globalPreset = parseSettingsPreset(globalSettings.permissionPreset, "global");
	return pickPermissionPreset(
		cliPresetOverride,
		honouredProjectPreset(settingsManager.isProjectTrusted(), projectPreset, globalPreset).preset,
		globalPreset,
	).preset;
}

function parseSettingsPreset(value: unknown, scope: "global" | "project"): PermissionPresetName | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid ${scope} permissionPreset ${JSON.stringify(value)}. Expected a string.`);
	}

	const preset = parsePermissionPresetName(value);
	if (!preset) {
		throw new Error(
			`Invalid ${scope} permissionPreset "${value}". Expected one of: ${PERMISSION_PRESET_NAMES.join(", ")}.`,
		);
	}
	return preset;
}
