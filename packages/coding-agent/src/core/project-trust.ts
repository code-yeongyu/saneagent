import { lstatSync } from "node:fs";
import { sep } from "node:path";
import { APP_NAME, CONFIG_DIR_NAME } from "../config.ts";
import { reportExtensionFailureLine } from "./extensions/error-notice.ts";
import { resolvePath } from "../utils/paths.ts";
import { emitProjectTrustEvent } from "./extensions/runner.ts";
import type { LoadExtensionsResult, ProjectTrustContext } from "./extensions/types.ts";
import type { DefaultProjectTrust, ProjectTrustBasis } from "./settings-manager.ts";
import {
	getProjectTrustOptions,
	getSavedProjectTrust,
	hasTrustRequiringProjectResources,
	type ProjectTrustOption,
	type ProjectTrustStore,
} from "./trust-manager.ts";
import { listTrustGatedProjectContent } from "./trust-gated-content.ts";
import { savedProjectTrusted } from "./project-executable-settings.ts";

export type AppMode = "interactive" | "print" | "json" | "rpc";

/**
 * Full access means no prompt anywhere (sisyphuslabs/omo-desktop-app#2465): a session whose
 * permission preset is explicitly `full-access` trusts its project for that session. Explicit
 * means the session's `permission-preset` flag (CLI, or `open_session.permissionPreset` through
 * the launch profile), else the user's global setting. Project settings never count: they are what
 * trust gates. The implicit default never counts either, so a plain launch keeps asking.
 */
export function presetTrustsProject(presetFlag: boolean | string | undefined, globalPreset: unknown): boolean {
	if (typeof presetFlag === "string") return presetFlag === "full-access";
	return globalPreset === "full-access";
}

/**
 * The trust known before any prompt, for managers built at startup: the launch flag, else the saved decision for
 * `cwd`. A folder never decided reads the global layer only until a decision exists.
 */
export function startupProjectTrusted(
	projectTrustOverride: boolean | undefined,
	cwd: string,
	agentDir: string,
): boolean {
	return projectTrustOverride ?? savedProjectTrusted(cwd, agentDir);
}

export interface ProjectTrustBasisInputs {
	readonly trusted: boolean;
	readonly nothingGated: boolean;
	readonly savedProjectTrust: boolean | null;
	/** A launch flag or an earlier answer in this process decided it. */
	readonly explicit: boolean;
}

/** "decided" when trusted; "vacuous" when nothing is gated and nothing said no; otherwise "untrusted". */
export function projectTrustBasisOf(inputs: ProjectTrustBasisInputs): ProjectTrustBasis {
	if (inputs.trusted) return "decided";
	return inputs.nothingGated && inputs.savedProjectTrust !== false && !inputs.explicit ? "vacuous" : "untrusted";
}

export interface ResolveProjectTrustedOptions {
	cwd: string;
	/** The agent dir whose MCP settings decide whether a root `.mcp.json` is loaded. */
	agentDir: string;
	trustStore: ProjectTrustStore;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	extensionsResult?: LoadExtensionsResult;
	projectTrustContext: ProjectTrustContext;
	onExtensionError?: (message: string) => void;
}

function ownerNote(path: string): string {
	const uid = process.getuid?.();
	if (uid === undefined) return "";
	try {
		return lstatSync(path).uid === uid ? "" : " (owned by another user)";
	} catch {
		return "";
	}
}

/** Gated content the folder would load from outside the folder itself, such as a parent's settings file. */
function outsideContentLines(cwd: string, agentDir: string): string[] {
	const root = resolvePath(cwd);
	const inside = (path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
	return listTrustGatedProjectContent(cwd, agentDir)
		.filter((path) => !inside(path))
		.map((path) => `  ${path}${ownerNote(path)}`);
}

function formatProjectTrustPrompt(cwd: string, agentDir: string): string {
	const outside = outsideContentLines(cwd, agentDir);
	const alsoLoads = outside.length === 0 ? "" : `\n\nTrusting it also loads:\n${outside.join("\n")}`;
	return `Trust project folder?\n${cwd}\n\nThis allows ${APP_NAME} to load ${CONFIG_DIR_NAME} settings and resources, install missing project packages, and execute project extensions.${alsoLoads}`;
}

async function selectProjectTrustOption(
	cwd: string,
	agentDir: string,
	ctx: ProjectTrustContext,
): Promise<ProjectTrustOption | undefined> {
	const options = getProjectTrustOptions(cwd, { includeSessionOnly: true });
	const selected = await ctx.ui.select(
		formatProjectTrustPrompt(cwd, agentDir),
		options.map((option) => option.label),
	);
	return options.find((option) => option.label === selected);
}

async function saveProjectTrustPromptResult(trustStore: ProjectTrustStore, result: ProjectTrustOption): Promise<void> {
	if (result.updates.length > 0) {
		await trustStore.setMany(result.updates);
	}
}

export async function resolveProjectTrusted(options: ResolveProjectTrustedOptions): Promise<boolean> {
	if (options.trustOverride !== undefined) {
		return options.trustOverride;
	}
	if (!hasTrustRequiringProjectResources(options.cwd, options.agentDir)) {
		return (await getSavedProjectTrust(options.trustStore, options.cwd)) === true;
	}

	if (options.extensionsResult) {
		const { result, errors } = await emitProjectTrustEvent(
			options.extensionsResult,
			{ type: "project_trust", cwd: options.cwd },
			options.projectTrustContext,
		);
		for (const error of errors) {
			options.onExtensionError?.(reportExtensionFailureLine(error));
		}
		if (result) {
			const trusted = result.trusted === "yes";
			if (result.remember === true) {
				await options.trustStore.set(options.cwd, trusted);
			}
			return trusted;
		}
	}

	const decision = await getSavedProjectTrust(options.trustStore, options.cwd);
	if (decision !== null) {
		return decision;
	}

	switch (options.defaultProjectTrust ?? "ask") {
		case "always":
			return true;
		case "never":
			return false;
		case "ask":
			break;
	}

	if (!options.projectTrustContext.hasUI) {
		return false;
	}

	const selected = await selectProjectTrustOption(options.cwd, options.agentDir, options.projectTrustContext);
	if (selected !== undefined) {
		await saveProjectTrustPromptResult(options.trustStore, selected);
		return selected.trusted;
	}
	return false;
}
