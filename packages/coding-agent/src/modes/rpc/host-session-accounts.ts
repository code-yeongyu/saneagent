/**
 * `senpi host session accounts` and `logout`: the session's connected provider accounts, and signing one out.
 * Every field printed is copied by name from the engine's answer (never spread), so a credential the engine might
 * ever add to a row cannot reach stdout.
 */
import { HOST_EXIT_OK, type HostOutcome } from "./host-outcome.ts";
import type { RpcClient } from "./rpc-client.ts";

/** One connected account: a provider-wide sign-in has `slotId: null`. */
export interface HostSessionAccount {
	readonly provider: string;
	readonly slotId: string | null;
	readonly loginId: string | null;
	readonly label: string | null;
}

export interface HostSessionLogout {
	readonly provider: string;
	readonly slotId?: string;
	readonly expectedLoginId?: string;
}

type AccountsClient = Pick<RpcClient, "getAuthProviders" | "getProviderAccounts">;

function text(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export async function listHostSessionAccounts(client: AccountsClient): Promise<HostSessionAccount[]> {
	const accounts: HostSessionAccount[] = [];
	for (const row of (await client.getAuthProviders()).providers) {
		if (!row.status.configured) continue;
		const provider = row.id;
		const loginId = text(row.loginId);
		const slots = await client.getProviderAccounts(provider);
		if (slots.length === 0) accounts.push({ provider, slotId: null, loginId, label: text(row.name) });
		for (const slot of slots)
			accounts.push({ provider, slotId: slot.name, loginId, label: text(slot.displayName) ?? slot.name });
	}
	return accounts;
}

export async function hostSessionAccounts(client: AccountsClient, sessionId: string | undefined): Promise<HostOutcome> {
	return {
		exitCode: HOST_EXIT_OK,
		payload: { action: "accounts", sessionId, accounts: await listHostSessionAccounts(client) },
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
	const status = text(answer?.status);
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: "logout",
			sessionId,
			provider: request.provider,
			...(request.slotId !== undefined && { slotId: request.slotId }),
			...(notices !== undefined && notices.length > 0 && { notices }),
			...(status !== null && { status }),
		},
	};
}
