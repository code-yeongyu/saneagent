import type { AccountSlot } from "./accounts.ts";
import { accountDirFor, removeAccountDir } from "./claude-cli-account-dir.ts";
import { readAccountLinks } from "./claude-cli-account-link.ts";
import { reloginPending } from "./claude-cli-relogin-pending.ts";
import { defaultExecutableDeps, resolveClaudeCodeExecutable } from "./executable.ts";

/**
 * Account dirs that are left over (senpi#5600): no slot references the dir, and its record names an account that is
 * signed in through a different dir. A re-link picks the newest of several dirs recording one name, and a re-login
 * whose old-dir cleanup failed leaves its old dir behind, so these dirs are referenced by nothing while they may still
 * hold a working Claude login. A dir with no readable record, or whose record names an account with no healthy Claude
 * CLI slot, is never listed: nothing shows it is a duplicate.
 */
async function duplicateAccountDirs(agentDir: string, accounts: readonly AccountSlot[]): Promise<string[]> {
	const referenced = new Set(accounts.flatMap((slot) => (slot.store === "claude-cli" ? [slot.dirId] : [])));
	const linkedDir = new Map(
		accounts.flatMap((slot) =>
			slot.store === "claude-cli" && slot.signInRequired === undefined ? [[slot.name, slot.dirId] as const] : [],
		),
	);
	return (await readAccountLinks(agentDir)).flatMap((link) => {
		const owner = linkedDir.get(link.name);
		return owner !== undefined && owner !== link.dirId && !referenced.has(link.dirId) ? [link.dirId] : [];
	});
}

export type RetireDuplicateAccountDirsOptions = {
	readonly agentDir: string;
	/** The stored accounts, read again under the auth.json lock before each removal. */
	readonly readAccounts: () => Promise<readonly AccountSlot[]>;
	readonly env: NodeJS.ProcessEnv;
	/** Told about every dir that could not be signed out or removed, so the user hears of it. */
	readonly report: (error: Error) => void;
};

/**
 * Signs out and removes each duplicate account dir (senpi#5600), outside the auth.json lock: the sign-out runs the
 * `claude` CLI, which must not hold the lock across a subprocess. A dir a live re-login may still roll back to is
 * kept: its marker is checked after the read that listed the dir, and a re-login writes the marker before it publishes
 * the slot that stops referencing the dir, so a listed dir is seen as pending. Each dir is then checked again against
 * a fresh read right before its removal, so a dir a slot references by then (a rolled-back re-login clears its marker
 * only after restoring the slot) is kept. `removeAccountDir` signs out first and only then removes; a sign-out that
 * cannot run still removes the dir and is reported, as an account removal is.
 */
export async function retireDuplicateAccountDirs(options: RetireDuplicateAccountDirsOptions): Promise<void> {
	const { agentDir, readAccounts, env, report } = options;
	const candidates = await duplicateAccountDirs(agentDir, await readAccounts());
	if (candidates.length === 0) return;
	let executable: string | undefined;
	try {
		executable = resolveClaudeCodeExecutable({ ...defaultExecutableDeps(), env: (key) => env[key] });
	} catch {
		executable = undefined;
	}
	for (const dirId of candidates) {
		if (await reloginPending(agentDir, dirId)) continue;
		if (!(await duplicateAccountDirs(agentDir, await readAccounts())).includes(dirId)) continue;
		const accountDir = accountDirFor(agentDir, dirId);
		try {
			const outcome = await removeAccountDir({ agentDir, dirId, executable, parentEnv: env });
			if (outcome === "removed_without_sign_out") {
				report(
					new Error(
						`Removed a duplicate Claude account dir (${accountDir}), but the Claude CLI sign-out could not run; its stored sign-in may remain in the Claude CLI's credential store.`,
					),
				);
			}
		} catch (error) {
			report(
				new Error(
					`A duplicate Claude account dir (${accountDir}) could not be removed: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}
}
