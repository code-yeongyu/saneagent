import { readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { envValue } from "../../../brand.ts";
import { isLinkedSignInStore } from "../../../linked-sign-in.ts";
import { logContinuityEvent } from "./session-observability.ts";

/** `<BRAND>_LINKED_SIGN_IN_OWNER_DIR`: the owner agent dir an app names when it launches an engine on that sign-in. */
const OWNER_DIR_SUFFIX = "LINKED_SIGN_IN_OWNER_DIR";

/**
 * The agent dir whose Claude CLI login this engine's claude-cli accounts run on, spelled the way the owner's engine
 * spells it: Claude Code keys a config dir's macOS Keychain item on the hash of the path as written, so a real path
 * that differs (a linked parent dir) would name another item. The launch environment decides when it names an
 * absolute path, whatever `auth.json` is; otherwise an `auth.json` link to the owner's file names the owner by the
 * link target's own spelling, never its real path. Undefined when this agent dir runs on its own login. In same-user
 * mode this is a record of the owner's consent, not a hard lock: the engine runs as the owner's user.
 */
export async function claudeCliLinkedOwnerDir(agentDir: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const declared = envValue(OWNER_DIR_SUFFIX, env);
	if (declared !== undefined) {
		if (isAbsolute(declared)) return declared;
		logContinuityEvent("linked_sign_in_owner_dir_invalid", { reason: "not_absolute" });
	}
	const authPath = join(agentDir, "auth.json");
	if (!(await isLinkedSignInStore(authPath))) return undefined;
	try {
		return dirname(resolve(dirname(authPath), await readlink(authPath)));
	} catch {
		return undefined;
	}
}
