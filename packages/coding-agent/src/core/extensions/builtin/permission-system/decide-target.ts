import * as path from "node:path";
import { isPresetRule, lastMatchNarrowed, RESTRICTIVENESS } from "./config.ts";
import { currentPathFacts, type PathFacts } from "./path-facts.ts";
import { evaluate, evaluateExternalSpelling, evaluateWithIdentity, type IdentityMatcher } from "./evaluate.ts";
import { type IdentityInput, PATH_PERMISSIONS } from "./identity-decision.ts";
import type { PermissionPresetLayer, PermissionPresetName, Rule, Ruleset } from "./types.ts";
import { Wildcard } from "./wildcard.ts";

export interface DecisionOptions {
	readonly approveBlanketAsk?: boolean;
	/**
	 * The tool asked for its `ask` to be approved (a tool-owned request's `autoApproveAsk`). Only an ask the user's own
	 * settings or CLI rules did not produce is approved; a user's explicit ask still prompts (senpi#6918).
	 */
	readonly autoApproveAsk?: boolean;
	readonly presetBound?: boolean;
	readonly ruleAliases?: readonly string[] | undefined;
	readonly originalPaths?: readonly string[] | undefined;
	readonly identity?: IdentityInput | undefined;
	/** The call's path facts, fetched off the host thread; absent, every path probe reads as pending (senpi#4565). */
	readonly facts?: PathFacts | undefined;
}

export interface Decision {
	readonly action: Rule["action"];
	readonly rules: readonly Rule[];
}

export interface DecisionContext {
	readonly staticRuleset: Ruleset;
	readonly approved: Ruleset;
	readonly preset: PermissionPresetName | undefined;
	/** Where `preset` came from; a project's own Full access never collapses the user's asks (senpi#6918). */
	readonly presetLayer: PermissionPresetLayer;
	readonly protectedStorePath: string | undefined;
	identityMatcher(permission: string, identity: IdentityInput | undefined): IdentityMatcher | undefined;
}

const unresolvedPattern = (code: string) => `(path could not be resolved: ${code})`;

export function decideTarget(
	context: DecisionContext,
	permission: string,
	target: string | readonly string[],
	options: DecisionOptions,
	approvedTarget = target,
	preserveAncestry = false,
	canonicalCase?: (value: string) => string,
): Decision {
	const identity = permission === "external_directory" ? undefined : options.identity;
	const matchesIdentity = context.identityMatcher(permission, identity);
	// An untrusted project's rules only narrow the layers before them (senpi#8333).
	const evaluateTarget = (ruleset: Ruleset) =>
		lastMatchNarrowed(ruleset, (rules) =>
			preserveAncestry
				? evaluateExternalSpelling(target, rules, canonicalCase)
				: evaluateWithIdentity(permission, target, rules, matchesIdentity),
		);
	const evaluateApproved = (approvedRuleset: Ruleset) =>
		preserveAncestry
			? evaluate(permission, approvedTarget, approvedRuleset)
			: evaluateWithIdentity(permission, approvedTarget, approvedRuleset, matchesIdentity);
	// 6.1.3 / 6.5.1: an unresolvable or alias-involved request while a DENY of its class exists or is
	// timed out is refused with the synthetic rule; a plain request never is.
	if (identity && PATH_PERMISSIONS.has(permission)) {
		const code = identity.failClosed ? "ETIMEDOUT" : identity.unresolvable;
		const denyExists = [...context.staticRuleset, ...context.approved].some(
			(rule) => rule.action === "deny" && Wildcard.match(permission, rule.permission),
		);
		if (code !== undefined && denyExists) {
			return { action: "deny", rules: [{ permission, pattern: unresolvedPattern(code), action: "deny" }] };
		}
	}
	// Defence in depth (HIGH 1): the agent's own tools never touch the approvals store, whatever
	// rules say. The target's real path is compared against the store's real path.
	if (context.protectedStorePath !== undefined && targetIsProtectedStore(context.protectedStorePath, target)) {
		return { action: "deny", rules: [{ permission, pattern: "*", action: "deny" }] };
	}
	if (!options.presetBound) {
		// HIGH 2: a configured (settings/CLI) decision outranks the preset's wildcard and any
		// approval. Evaluate the user's rules with their own last-match order; when the user's
		// decision is a deny it wins outright, and a preset wildcard-ask never masks it. A user ask
		// decides too, even when a later preset layer (project or CLI preset) holds the last match, so
		// it always prompts and a tool's autoApproveAsk never approves it (senpi#6918). The preset
		// only fills the gap the user left: no user rule matched, or a stricter later deny, which the
		// `configured` deny return below decides before any ask is considered (deny > ask > allow).
		const userRules = context.staticRuleset.filter((rule) => !isPresetRule(rule));
		const userRule = evaluateTarget(userRules);
		if (userRules.includes(userRule) && userRule.action === "deny") {
			return { action: "deny", rules: [{ ...userRule }] };
		}
		const configured = evaluateTarget(context.staticRuleset);
		if (configured.action === "deny") return { action: "deny", rules: [{ ...configured }] };
		const approvedRule = evaluateApproved(context.approved);
		if (context.approved.includes(approvedRule) && approvedRule.action === "allow") {
			return { action: "allow", rules: [{ ...approvedRule }] };
		}
		// Full access means no prompts: a settings/CLI ask collapses to allow here, while a deny
		// stays denied. This is the one dedicated full-access decision (senpi#2465). It applies only
		// when the person chose Full access (CLI, global settings or the default); a repository's own
		// `.senpi/settings.json` naming it must not silence the user's asks (senpi#6918).
		const userAsk = userRules.includes(userRule) && userRule.action === "ask";
		const decided = userAsk ? userRule : configured;
		const approvable = decided.action === "ask" && options.autoApproveAsk === true && !userAsk;
		// An allowlist of the layers a person chooses: any other value, a missing one included, fails closed.
		const userChosen =
			context.presetLayer === "cli" || context.presetLayer === "global" || context.presetLayer === "default";
		const fullAccess = context.preset === "full-access" && userChosen;
		const action = (fullAccess && decided.action === "ask") || approvable ? "allow" : decided.action;
		return { action, rules: [{ ...decided }] };
	}
	const presetRules = context.staticRuleset.filter((rule) => isPresetRule(rule));
	const userRules = context.staticRuleset.filter((rule) => !isPresetRule(rule));
	const presetRule = evaluateTarget(presetRules);
	const preset =
		presetRule.action === "ask" && (options.approveBlanketAsk || options.autoApproveAsk)
			? "allow"
			: presetRule.action;
	const userRule = evaluateTarget(userRules);
	const user = userRules.includes(userRule) ? userRule.action : undefined;
	const combined = user === undefined || RESTRICTIVENESS[preset] >= RESTRICTIVENESS[user] ? preset : user;
	const rules = [presetRule, ...(user === undefined ? [] : [userRule])].map((rule) => ({ ...rule }));
	if (combined !== "ask") return { action: combined, rules };
	const remembered = evaluateApproved(context.approved);
	if (context.approved.includes(remembered) && remembered.action === "allow") {
		return { action: "allow", rules: [...rules, { ...remembered }] };
	}
	return { action: "ask", rules };
}

/** True when any target path resolves (real path, case-folded on macOS) to the approvals store. */
function targetIsProtectedStore(store: string, target: string | readonly string[]): boolean {
	const targets = typeof target === "string" ? [target] : target;
	for (const value of targets) {
		const resolved = canonicalForCompare(value);
		if (resolved !== undefined && resolved === canonicalForCompare(store)) return true;
	}
	return false;
}

/**
 * The real path to compare, case-folded on macOS. A path that does not exist yet (the store, and
 * possibly its directories, before the first answer is written) resolves through its nearest
 * EXISTING ancestor's real path at any depth, plus the missing tail, so the agent cannot create the
 * store first. A bare name has no directory part and cannot name the store, which lives outside the
 * workspace.
 */
function canonicalForCompare(value: string): string | undefined {
	if (!value.includes("/") && !value.includes(path.sep)) return undefined;
	const fold = (real: string) => (process.platform === "darwin" ? real.toLowerCase() : real);
	const facts = currentPathFacts();
	let existing = path.resolve(value);
	const missing: string[] = [];
	for (;;) {
		try {
			// Read from the call's prefetched facts: a synchronous realpath here parked a host on a macOS /home (senpi#4565).
			return fold(path.join(facts.realpath(existing), ...missing));
		} catch {
			const parent = path.dirname(existing);
			if (parent === existing) return undefined;
			missing.unshift(path.basename(existing));
			existing = parent;
		}
	}
}
