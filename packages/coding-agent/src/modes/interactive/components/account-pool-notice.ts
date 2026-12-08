import type { AccountPoolBlockedAccount, AccountPoolNextStep, ProviderDiagnostic } from "@earendil-works/pi-ai";

function at(epochMs: number): string {
	return new Date(epochMs).toISOString();
}

function accountLine(account: AccountPoolBlockedAccount): string {
	const until =
		account.blockedUntil === undefined ? "until someone acts" : `available again at ${at(account.blockedUntil)}`;
	return `  ${account.name}: ${account.reason.replaceAll("_", " ")}, ${until}`;
}

function nextStepLine(step: AccountPoolNextStep): string {
	switch (step.kind) {
		case "wait":
			return `The soonest account is available again at ${at(step.resetsAt)}.`;
		case "relogin":
			return `Sign in again with /login for ${step.accounts.join(", ")}.`;
		case "unblock":
			return `Unblock or reset the account ${step.account} to use this provider again.`;
		default:
			return step satisfies never;
	}
}

/**
 * The calm notice for a turn every account of a pool refused (senpi#8286), built only from the diagnostic's typed
 * fields: which accounts are out, why, until when, and the next step. Undefined when the failure is not such a refusal.
 */
export function accountPoolNoticeText(diagnostic: ProviderDiagnostic | undefined): string | undefined {
	const pool = diagnostic?.accountPool;
	if (pool === undefined) return undefined;
	return [
		"Every account for this provider is paused right now.",
		...pool.accounts.map(accountLine),
		nextStepLine(pool.nextStep),
	].join("\n");
}
