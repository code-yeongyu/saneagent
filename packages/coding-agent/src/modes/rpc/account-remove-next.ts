/**
 * `account_remove`'s `next`: the account the session's next turn on that provider starts on once the removal is done,
 * read from the rotation stream's own first pick. `null` when no remaining account could serve that turn; absent when
 * the provider's lane picks its account per request, so the engine cannot name it ahead of the request.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import { getCredentialAccounts } from "../../core/credential-accounts.ts";
import { CredentialFailoverError } from "../../core/credential-pool/failover.ts";

export type RemovedAccountNext = { readonly name: string } | null;

export async function nextAccountAfterRemoval(
	session: AgentSession,
	provider: string,
): Promise<{ next?: RemovedAccountNext }> {
	if ((await getCredentialAccounts(session.modelRegistry.authStorage, provider)).length === 0) return { next: null };
	const model =
		session.model?.provider === provider
			? session.model
			: session.modelRegistry.getAll().find((candidate) => candidate.provider === provider);
	if (!model) return {};
	try {
		const name = await session.modelRuntime.getSessionNextAccount(model, session.sessionManager.getSessionId());
		return name === undefined ? {} : { next: { name } };
	} catch (error) {
		if (error instanceof CredentialFailoverError) return { next: null };
		throw error;
	}
}
