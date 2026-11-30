import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";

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

/** The agent dir that owns a linked store: the directory its `auth.json` really lives in; undefined when not linked. */
export async function linkedSignInOwnerDir(authPath: string | undefined): Promise<string | undefined> {
	if (authPath === undefined || !(await isLinkedSignInStore(authPath))) return undefined;
	try {
		return dirname(await realpath(authPath));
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
