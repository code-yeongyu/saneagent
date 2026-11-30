import { createHash } from "node:crypto";
import type { ClaudeCliAccountSlot } from "./accounts.ts";
import { activeBoundary } from "./auth-lane-boundary.ts";
import {
	accountDirFor,
	claudeCliSharedRoot,
	ensureAccountDir,
	readClaudeCliAccessToken,
} from "./claude-cli-account-dir.ts";
import { buildClaudeCliEnvironment } from "./claude-cli-environment.ts";
import { claudeCliLinkedOwnerDir } from "./claude-cli-linked-owner.ts";

const LINKED_SIGN_IN_EXPIRED_ERROR =
	"authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired. " +
	"Open OmO here and send it one message to renew it, or sign in again.";

export type PreparedClaudeCliSlot = {
	env: Record<string, string | undefined>;
	credentialDigest: string;
	/** Runs on the owner's login: no initialization leak check, and account blocks live for the turn only. */
	linked: boolean;
	/** The CLI reads the owner's macOS login itself, so a login it cannot read is the owner's to fix. */
	ownerSignIn: boolean;
};

/**
 * A claude-cli account turn: no token, only the account's own config dir (its links repaired first, so the
 * transcript lands in the shared root). Every inherited auth variable is stripped, so the CLI can only use
 * the login in its own store.
 */
export async function prepareClaudeCliSlot(
	environment: NodeJS.ProcessEnv,
	slot: ClaudeCliAccountSlot,
): Promise<PreparedClaudeCliSlot> {
	const agentDir = activeBoundary.getAgentDir();
	const accountDir = ensureAccountDir({ agentDir, dirId: slot.dirId, sharedRoot: claudeCliSharedRoot(environment) });
	const env = buildClaudeCliEnvironment(environment, { configDir: accountDir });
	// An account on the owner's login lives in the owner's account dir; the CLI keeps this agent dir's own config dir,
	// so nothing of the owner's is written by senpi.
	const ownerDir = await claudeCliLinkedOwnerDir(agentDir, environment);
	if (ownerDir === undefined) {
		const credentialDigest = createHash("sha256").update(`claude-cli\0${accountDir}`).digest("hex");
		return { env, credentialDigest, linked: false, ownerSignIn: false };
	}
	const ownerAccountDir = accountDirFor(ownerDir, slot.dirId);
	// On macOS the login is a Keychain item only the claude binary may read, and only the CLI refreshes it: the CLI is
	// pointed at the owner's item and reads and renews it in place; senpi reads no token.
	if (activeBoundary.platform() === "darwin") {
		return {
			env: { ...env, CLAUDE_SECURESTORAGE_CONFIG_DIR: ownerAccountDir },
			credentialDigest: createHash("sha256").update(`claude-cli-linked\0${ownerAccountDir}`).digest("hex"),
			linked: true,
			ownerSignIn: true,
		};
	}
	// The file store elsewhere: its current token is read, never refreshed or copied.
	const access = await readClaudeCliAccessToken(ownerAccountDir, activeBoundary.now());
	if (access === undefined) throw new Error(LINKED_SIGN_IN_EXPIRED_ERROR);
	return {
		env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: access },
		credentialDigest: createHash("sha256").update(access).digest("hex"),
		linked: true,
		ownerSignIn: false,
	};
}
