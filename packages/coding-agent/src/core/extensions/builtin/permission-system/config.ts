import os from "node:os";
import type { Action, PermissionConfig, PermissionPresetName, Rule, Ruleset } from "./types.ts";
import { rulePermissionMatches } from "./tool-name-aliases.ts";

export const EDIT_TOOLS = ["edit", "write", "apply_patch", "multiedit"];
export const DEFAULT_PERMISSION_PRESET: PermissionPresetName = "full-access";
export const ACCEPT_EDITS_PERMISSION_PRESET_CAPABILITY = "permission_preset_accept_edits";
export const AUTO_PERMISSION_PRESET_CAPABILITY = "permission_preset_auto";

const PERMISSION_PRESET_RULES: Record<PermissionPresetName, Ruleset> = {
	"full-access": [{ permission: "*", pattern: "*", action: "allow" }],
	workspace: [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "allow" },
		{ permission: "bash", pattern: "*", action: "allow" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	"accept-edits": [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "allow" },
		{ permission: "bash", pattern: "*", action: "ask" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	// Ask for everything; auto-policy.ts approves, over this rule only, the calls on its allowlist.
	auto: [{ permission: "*", pattern: "*", action: "ask" }],
	"read-only": [
		{ permission: "*", pattern: "*", action: "ask" },
		{ permission: "read", pattern: "*", action: "allow" },
		{ permission: "list", pattern: "*", action: "allow" },
		{ permission: "grep", pattern: "*", action: "allow" },
		{ permission: "edit", pattern: "*", action: "ask" },
		{ permission: "bash", pattern: "*", action: "ask" },
		{ permission: "external_directory", pattern: "*", action: "ask" },
	],
	ask: [{ permission: "*", pattern: "*", action: "ask" }],
};

/**
 * The presets each preset contains: every call the listed preset runs without a prompt, the key preset runs without one
 * too (senpi#8324). This is a partial order, not a ranking: `auto` approves allowlisted read-only shell commands that
 * `accept-edits` asks for, and asks for credential-path reads that `read-only` allows.
 */
const PRESETS_WITHIN: Record<PermissionPresetName, readonly PermissionPresetName[]> = {
	"full-access": ["full-access", "workspace", "accept-edits", "auto", "read-only", "ask"],
	workspace: ["workspace", "accept-edits", "auto", "read-only", "ask"],
	"accept-edits": ["accept-edits", "read-only", "ask"],
	auto: ["auto", "ask"],
	"read-only": ["read-only", "ask"],
	ask: ["ask"],
};

/** True when `preset` runs nothing without a prompt that `bound` would prompt for. */
export function presetWithin(preset: PermissionPresetName, bound: PermissionPresetName): boolean {
	return PRESETS_WITHIN[bound].includes(preset);
}

export function expand(path: string): string {
	if (path.startsWith("~/")) {
		return os.homedir() + path.slice(1);
	}
	if (path === "~") {
		return os.homedir();
	}
	if (path.startsWith("$HOME/")) {
		return os.homedir() + path.slice(5);
	}
	if (path.startsWith("$HOME")) {
		return os.homedir() + path.slice(5);
	}
	return path;
}

const ACTIONS: readonly Action[] = ["allow", "ask", "deny"];

/** A settings entry whose action is not exactly one of allow, ask or deny. */
export interface UnknownAction {
	readonly permission: string;
	readonly pattern: string;
	readonly value: unknown;
}

/**
 * The rules of a settings `permission` map. Settings JSON is not checked against `PermissionConfig`, so an action that is
 * not exactly `allow`, `ask` or `deny` (`"Allow"`, `true`, `"allow "`) fails closed: it becomes `ask`, never an allow
 * and never a value the decisions would read as one, and `onUnknown` hears of it (senpi#8338).
 */
export function fromConfig(config: PermissionConfig, onUnknown?: (entry: UnknownAction) => void): Ruleset {
	const rules: Rule[] = [];
	const push = (permission: string, pattern: string, value: unknown) => {
		const action = ACTIONS.find((candidate) => candidate === value);
		if (action === undefined) onUnknown?.({ permission, pattern, value });
		rules.push({ permission, pattern, action: action ?? "ask" });
	};

	for (const [permission, value] of Object.entries(config) as [string, unknown][]) {
		// A `null` map is malformed, not an action: it throws, as it always did, so the permission setup fails closed.
		if (value === null) throw new Error(`Invalid permission rules for "${permission}": null`);
		if (typeof value !== "object") {
			push(permission, "*", value);
		} else {
			for (const [pattern, action] of Object.entries(value)) push(permission, expand(pattern), action);
		}
	}

	return rules;
}

const presetRules = new WeakSet<Rule>();

export function rulesForPreset(preset: PermissionPresetName): Ruleset {
	return PERMISSION_PRESET_RULES[preset].map((rule) => {
		const copy = { ...rule };
		presetRules.add(copy);
		return copy;
	});
}

/** True only for a rule object produced by `rulesForPreset`, never for a user's identical rule. */
export function isPresetRule(rule: Rule): boolean {
	return presetRules.has(rule);
}

const narrowOnlyRules = new WeakSet<Rule>();

/** Copies of an untrusted project's own rules, marked so they can only narrow the layers before them (senpi#8333). */
export function narrowOnly(rules: Ruleset): Ruleset {
	return rules.map((rule) => {
		const copy = { ...rule };
		narrowOnlyRules.add(copy);
		return copy;
	});
}

/** deny > ask > allow. */
export const RESTRICTIVENESS: Readonly<Record<Rule["action"], number>> = { allow: 0, ask: 1, deny: 2 };

/**
 * Last match wins over `ruleset`, except that a narrow-only rule takes effect only where it is stricter than what the
 * rules before it decide (or where none of them matched); rules after it (the CLI's) still override it as before.
 */
export function lastMatchNarrowed<R extends Rule | undefined>(ruleset: Ruleset, decide: (rules: Ruleset) => R): R {
	const marks = ruleset.map((rule) => narrowOnlyRules.has(rule));
	const first = marks.indexOf(true);
	if (first === -1) return decide(ruleset);
	const last = marks.lastIndexOf(true);
	const after = ruleset.filter((_, index) => index > last && !marks[index]);
	const later = decide(after);
	if (later !== undefined && after.includes(later)) return later;
	const before = ruleset.filter((_, index) => index < first);
	const narrowing = ruleset.filter((_, index) => marks[index]);
	const earlier = decide(before);
	const project = decide(narrowing);
	if (project === undefined || !narrowing.includes(project)) return earlier;
	if (earlier === undefined || !before.includes(earlier)) return project;
	return RESTRICTIVENESS[project.action] > RESTRICTIVENESS[earlier.action] ? project : earlier;
}

export function merge(...rulesets: Ruleset[]): Ruleset {
	return rulesets.flat();
}

export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
	const result = new Set<string>();

	for (const tool of tools) {
		const permission = EDIT_TOOLS.includes(tool) ? "edit" : tool;

		const rule = lastMatchNarrowed(ruleset, (rules) =>
			rules.findLast((rule) => rulePermissionMatches(permission, rule.permission)),
		);

		if (rule && rule.pattern === "*" && rule.action === "deny") {
			result.add(tool);
		}
	}

	return result;
}
