import { describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { CredentialFailoverError } from "../../src/core/credential-pool/failover.ts";
import { nextAccountAfterRemoval } from "../../src/modes/rpc/account-remove-next.ts";

function sessionWith(next: () => Promise<string | undefined>): AgentSession {
	const authStorage = AuthStorage.inMemory({ openai: { type: "api_key", key: "sk-remaining" } });
	return {
		model: { provider: "openai", id: "gpt-test" },
		modelRegistry: { authStorage, getAll: () => [] },
		modelRuntime: { getSessionNextAccount: next },
		sessionManager: { getSessionId: () => "session-1" },
	} as unknown as AgentSession;
}

describe("account_remove next", () => {
	it("leaves next out when the provider's lane picks its account per request", async () => {
		expect(
			await nextAccountAfterRemoval(
				sessionWith(async () => undefined),
				"openai",
			),
		).toEqual({});
	});

	it("answers null when no remaining account could serve the next turn", async () => {
		const refused = async () => {
			throw new CredentialFailoverError({ kind: "fail_request" }, new Error("all blocked"));
		};
		expect(await nextAccountAfterRemoval(sessionWith(refused), "openai")).toEqual({ next: null });
	});

	it("names the engine's pick", async () => {
		expect(
			await nextAccountAfterRemoval(
				sessionWith(async () => "default"),
				"openai",
			),
		).toEqual({
			next: { name: "default" },
		});
	});
});
