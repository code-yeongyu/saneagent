import { realpath } from "node:fs/promises";
import * as path from "node:path";
import { containsPrefix } from "./alias-detector.ts";
import type { IdentityInput } from "./identity-decision.ts";
import type { CanonicalPath } from "./path-identity.ts";
import type { RuleIdentityCache } from "./rule-identity-cache.ts";

const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

class IdentityDeadline extends Error {
	readonly code = "ETIMEDOUT";
}

/** The physical path: a missing tail keeps its spelling under its resolved parent. Asynchronous, no open(). */
async function physical(value: string): Promise<string> {
	try {
		return await realpath(value);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const parent = path.dirname(value);
		if (parent === value) return value;
		return path.join(await physical(parent), path.basename(value));
	}
}

function withinDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new IdentityDeadline("ETIMEDOUT")), deadlineMs);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * The identity of a request while the resolver worker could not start (fail closed). The executed paths are
 * resolved here, asynchronously, so a rule written on the real path still matches an alias of it. A request that
 * lands under the real prefix of a deny or ask rule of its class, with an alias on either side (the request's
 * spelling or the rule's), is marked `failClosed`: the rule a resolved spelling would meet decides it.
 * A path that cannot be resolved in time is `unresolvable`; either one is refused while a deny of the class exists.
 */
export async function unavailableIdentity(
	cache: RuleIdentityCache,
	permission: string,
	executed: readonly string[],
	cwd: string | undefined,
	rewrite: (value: string) => string,
	deadlineMs: number,
): Promise<IdentityInput> {
	const work = async (): Promise<IdentityInput> => {
		const canonical: CanonicalPath[] = [];
		let unresolvable: string | undefined;
		let aliased = false;
		for (const value of executed) {
			const lexical = path.resolve(cwd ?? process.cwd(), value);
			try {
				const real = await physical(lexical);
				canonical.push({ path: real, foldCase: FOLD_CASE });
				if (real !== lexical) aliased = true;
			} catch (error) {
				unresolvable = (error as { code?: string }).code ?? "EUNKNOWN";
			}
		}
		const failClosed = await reachesGuardedRule(cache, permission, canonical, aliased, rewrite);
		return {
			canonical,
			...(unresolvable === undefined ? {} : { unresolvable }),
			...(failClosed ? { failClosed } : {}),
		};
	};
	try {
		return await withinDeadline(work(), deadlineMs);
	} catch (error) {
		if (error instanceof IdentityDeadline) return { canonical: [], unresolvable: error.code };
		throw error;
	}
}

async function reachesGuardedRule(
	cache: RuleIdentityCache,
	permission: string,
	canonical: readonly CanonicalPath[],
	requestAliased: boolean,
	rewrite: (value: string) => string,
): Promise<boolean> {
	for (const rule of cache.guardedRules(permission)) {
		const prefix = cache.anchoredPrefix(rule.pattern);
		if (prefix === "") continue;
		const rulePhysical = await physical(prefix).catch(() => prefix);
		// Without an alias on either side the spelling already decides; the rule matches by itself.
		if (!requestAliased && rulePhysical === prefix) continue;
		for (const request of canonical) {
			if (containsPrefix(rulePhysical, request.path, rewrite, request.foldCase, (v) => v)) return true;
		}
	}
	return false;
}
