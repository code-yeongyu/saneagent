/**
 * `senpi host session accounts`, `logout` and `remove-account`: a session's connected provider accounts, signing a
 * provider out and removing one account. Every field printed is copied by name from the engine's answer (never
 * spread), so a credential the engine might ever add to a row cannot reach stdout.
 */
import { HOST_EXIT_OK, type HostOutcome } from "./host-outcome.ts";
import type { RpcClient } from "./rpc-client.ts";
import type { RpcProviderAccount } from "./rpc-types.ts";

export type ProviderAccountSummary = Pick<
	RpcProviderAccount,
	"name" | "displayName" | "source" | "blocked" | "blockedReason" | "blockedUntil" | "pinned" | "lastSuccessAt"
>;

export interface ProviderAccounts {
	readonly provider: string;
	readonly accounts: ProviderAccountSummary[];
}

export interface HostSessionLogout {
	readonly provider: string;
	readonly slotId?: string;
	readonly expectedLoginId?: string;
}

export interface HostSessionRemoveAccount {
	readonly provider: string;
	readonly name: string;
}

type AccountsClient = Pick<RpcClient, "getAuthProviders" | "getProviderAccounts">;

function summary(account: RpcProviderAccount): ProviderAccountSummary {
	return {
		name: account.name,
		...(account.displayName !== undefined && { displayName: account.displayName }),
		source: account.source,
		blocked: account.blocked,
		...(account.blockedReason !== undefined && { blockedReason: account.blockedReason }),
		...(account.blockedUntil !== undefined && { blockedUntil: account.blockedUntil }),
		pinned: account.pinned,
		...(account.lastSuccessAt !== undefined && { lastSuccessAt: account.lastSuccessAt }),
	};
}

export async function listHostSessionAccounts(client: AccountsClient): Promise<ProviderAccounts[]> {
	const providers: ProviderAccounts[] = [];
	for (const row of (await client.getAuthProviders()).providers) {
		if (!row.status.configured) continue;
		providers.push({ provider: row.id, accounts: (await client.getProviderAccounts(row.id)).map(summary) });
	}
	return providers;
}

export async function hostSessionAccounts(client: AccountsClient, sessionId: string | undefined): Promise<HostOutcome> {
	return {
		exitCode: HOST_EXIT_OK,
		payload: { action: "accounts", sessionId, providers: await listHostSessionAccounts(client) },
	};
}

/** A refusal (`stale_login`, `linked_signin`) throws an RpcCommandError the runner maps to a non-zero refusal. */
export async function hostSessionLogout(
	client: Pick<RpcClient, "logout">,
	sessionId: string | undefined,
	request: HostSessionLogout,
): Promise<HostOutcome> {
	const answer = await client.logout(request.provider, {
		...(request.slotId !== undefined && { slotId: request.slotId }),
		...(request.expectedLoginId !== undefined && { expectedLoginId: request.expectedLoginId }),
	});
	const notices = answer?.notices?.filter((notice): notice is string => typeof notice === "string");
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: "logout",
			sessionId,
			provider: request.provider,
			...(request.slotId !== undefined && { slotId: request.slotId }),
			...(notices !== undefined && notices.length > 0 && { notices }),
			...(typeof answer?.status === "string" && { status: answer.status }),
		},
	};
}

export async function hostSessionRemoveAccount(
	client: Pick<RpcClient, "removeProviderAccount">,
	sessionId: string | undefined,
	request: HostSessionRemoveAccount,
): Promise<HostOutcome> {
	const { notice, next } = await client.removeProviderAccount(request.provider, request.name);
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: "remove-account",
			sessionId,
			provider: request.provider,
			name: request.name,
			...(typeof notice === "string" && { notice }),
			...(next === null && { next: null }),
			...(typeof next?.name === "string" && { next: { name: next.name } }),
		},
	};
}
