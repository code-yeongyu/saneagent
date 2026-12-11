/**
 * senpi#6246 review: the real-config-dir guard in src/config.ts compares every form a path takes, as written and
 * through the links it resolves through (a symlinked home, a link into the config dir, a Windows short name like
 * RUNNER~1), case-folded where the file system is case-insensitive. That takes synchronous file system calls, which
 * the session path may not make, so the canonicalization lives here and the test preload installs it.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AGENT_DIR_GUARD_PATH_FORMS_KEY, foldAgentDirGuardCase } from "../../src/utils/paths.ts";

/** The absolute path as written and with its deepest existing ancestor resolved through links, case-folded. */
export function agentDirGuardPathForms(path: string): readonly string[] {
	const absolute = resolve(path);
	const forms = new Set([foldAgentDirGuardCase(absolute)]);
	const rest: string[] = [];
	for (let current = absolute; ; current = dirname(current)) {
		try {
			forms.add(foldAgentDirGuardCase(join(realpathSync.native(current), ...rest)));
			break;
		} catch {
			if (dirname(current) === current) break;
			rest.unshift(basename(current));
		}
	}
	return [...forms];
}

export function installAgentDirGuardPathForms(): void {
	Reflect.set(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY, agentDirGuardPathForms);
}
