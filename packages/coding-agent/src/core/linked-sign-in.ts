import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * A sign-in store whose `auth.json` is a link to another agent dir's file: an app that runs an engine on the
 * owner's sign-in (the dori.bot desktop links the owner's `~/.omo/agent/auth.json` into a Dori's agent dir). Such a
 * store belongs to its owner. This engine reads it and never writes it: a write would replace the link with a forked
 * copy, and a token exchange would rotate a refresh token the owner still holds.
 */
export async function isLinkedSignInStore(authPath: string | undefined): Promise<boolean> {
	if (authPath === undefined) return false;
	try {
		return (await lstat(authPath)).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * The agent dir that owns a linked store, by two names: `spelled`, the link's target as written (resolved against the
 * link's own dir, never through further links), which is how the owner's engine spells its agent dir; `resolved`, the
 * directory its `auth.json` really lives in. They differ when a component of the owner's path is itself a link (a
 * symlinked `~/.omo`, macOS `/var`), and anything keyed on the path as spelled, such as the claude CLI's Keychain item
 * (senpi#7968), must use `spelled`. Undefined when not linked or the link is dangling.
 */
export type LinkedSignInOwner = { readonly spelled: string; readonly resolved: string };

export async function linkedSignInOwner(authPath: string | undefined): Promise<LinkedSignInOwner | undefined> {
	if (authPath === undefined || !(await isLinkedSignInStore(authPath))) return undefined;
	try {
		const [target, real] = await Promise.all([readlink(authPath), realpath(authPath)]);
		return { spelled: dirname(resolve(dirname(authPath), target)), resolved: dirname(real) };
	} catch {
		return undefined;
	}
}

/** A write to a linked sign-in store, refused before anything was changed or exchanged. */
export class LinkedSignInError extends Error {
	readonly code = "linked_signin";

	constructor(authPath: string) {
		super(
			`linked_signin: ${authPath} is another account's sign-in shared with this engine; sign in or out where it belongs`,
		);
		this.name = "LinkedSignInError";
	}
}
