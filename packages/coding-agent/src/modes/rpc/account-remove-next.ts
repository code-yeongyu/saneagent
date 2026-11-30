/**
 * `account_remove`'s `next`: the account the session's next turn on that provider starts on once the removal is done,
 * read from the rotation stream's own first pick, or the one unblocked account left when the stream no longer rotates
 * (a single stored account is what the request authenticates as). `null` when no remaining account could serve that
 * turn; absent when the provider's lane picks among several accounts per request, so the engine cannot name it ahead.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import { getCredentialAccounts } from "../../core/credential-accounts.ts";
import { CredentialFailoverError } from "../../core/credential-pool/failover.ts";

export type RemovedAccountNext = { readonly name: string } | null;

export async function nextAccountAfterRemoval(
	session: AgentSession,
	provider: string,
): Promise<{ next?: RemovedAccountNext }> {
	const remaining = await getCredentialAccounts(session.modelRegistry.authStorage, provider);
	if (remaining.length === 0) return { next: null };
	const only = remaining.length === 1 && remaining[0]?.blocked === false ? { next: { name: remaining[0].name } } : {};
	const model =
		session.model?.provider === provider
			? session.model
			: session.modelRegistry.getAll().find((candidate) => candidate.provider === provider);
	if (!model) return only;
	try {
		const name = await session.modelRuntime.getSessionNextAccount(model, session.sessionManager.getSessionId());
		return name === undefined ? only : { next: { name } };
	} catch (error) {
		if (error instanceof CredentialFailoverError) return { next: null };
		throw error;
	}
}
