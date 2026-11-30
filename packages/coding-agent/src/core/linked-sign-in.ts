import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A sign-in store whose `auth.json` is a link to another agent dir's file: an app that runs an engine on the
 * owner's sign-in (the dori.bot desktop links the owner's `~/.omo/agent/auth.json` into a Dori's agent dir). Such a
 * store belongs to its owner. This engine reads it and never writes it: a write would replace the link with a forked
 * copy, and a token exchange would rotate a refresh token the owner still holds.
 */
export function isLinkedSignInStore(authPath: string | undefined): boolean {
	if (authPath === undefined) return false;
	try {
		return lstatSync(authPath).isSymbolicLink();
	} catch {
		return false;
	}
}

/** The agent dir that owns a linked store: the directory its `auth.json` really lives in; undefined when not linked. */
export function linkedSignInOwnerDir(authPath: string | undefined): string | undefined {
	if (authPath === undefined || !isLinkedSignInStore(authPath)) return undefined;
	try {
		return dirname(realpathSync(authPath));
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
