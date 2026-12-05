import { describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { CredentialFailoverError } from "../../src/core/credential-pool/failover.ts";
import { nextAccountAfterRemoval } from "../../src/modes/rpc/account-remove-next.ts";

const ONE = { openai: { type: "api_key", key: "sk-remaining" } };
const TWO = {
	openai: {
		type: "api_key",
		key: "sk-b",
		accounts: [
			{ name: "b", key: "sk-b", source: "login" },
			{ name: "c", key: "sk-c", source: "login" },
		],
	},
};

function sessionWith(stored: object, next: () => Promise<string | undefined>): AgentSession {
	const authStorage = AuthStorage.inMemory(stored as Parameters<typeof AuthStorage.inMemory>[0]);
	return {
		model: { provider: "openai", id: "gpt-test" },
		modelRegistry: { authStorage, getAll: () => [] },
		modelRuntime: { getSessionNextAccount: next },
		sessionManager: { getSessionId: () => "session-1" },
	} as unknown as AgentSession;
}

describe("account_remove next", () => {
	it("leaves next out when several accounts remain and the provider's lane picks per request", async () => {
		expect(
			await nextAccountAfterRemoval(
				sessionWith(TWO, async () => undefined),
				"openai",
			),
		).toEqual({});
	});

	it("names the one account left when the stream no longer rotates", async () => {
		expect(
			await nextAccountAfterRemoval(
				sessionWith(ONE, async () => undefined),
				"openai",
			),
		).toEqual({
			next: { name: "default" },
		});
	});

	it("answers null when no remaining account could serve the next turn", async () => {
		const refused = async () => {
			throw new CredentialFailoverError({ kind: "fail_request" }, new Error("all blocked"));
		};
		expect(await nextAccountAfterRemoval(sessionWith(TWO, refused), "openai")).toEqual({ next: null });
	});

	it("names the engine's pick", async () => {
		expect(
			await nextAccountAfterRemoval(
				sessionWith(TWO, async () => "c"),
				"openai",
			),
		).toEqual({
			next: { name: "c" },
		});
	});
});
