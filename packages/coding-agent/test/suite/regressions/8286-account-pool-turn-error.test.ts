/**
 * senpi#8286: when every account of a pool is blocked, the turn error's typed diagnostic lists each account (name,
 * block reason, `blockedUntil` or none) and a typed next step, in this precedence: wait for the soonest account that
 * comes back on its own; re-login when every block is a failed login; otherwise unblock or reset a named account.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { AccountSlot } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { selectAccount } from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { anthropicSubscriptionDiagnostic } from "../../../src/core/extensions/builtin/anthropic-subscription/provider-diagnostic.ts";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { selectAccount as selectCursorAccount } from "../../../src/core/extensions/builtin/cursor-cli-oauth/affinity.ts";
import { cursorCliDiagnostic } from "../../../src/core/extensions/builtin/cursor-cli-oauth/provider-diagnostic.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { createHarness } from "../harness.ts";

const NOW = Date.parse("2026-12-08T10:00:00.000Z");
const LIMITED_UNTIL = Date.parse("2026-12-08T13:00:00.000Z");
const BILLING_PROBE = Date.parse("2026-12-08T10:05:00.000Z");
/** A failed login is stored with a far deadline; it still lasts until a new login. */
const LOGIN_HOLD = Date.parse("2026-12-10T10:00:00.000Z");

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

function account(name: string, index: number, blockReason: string, blockedUntil = LOGIN_HOLD): AccountSlot {
	return {
		name,
		source: "login",
		store: "claude-cli",
		dirId: index.toString(16).padStart(32, "0"),
		blockReason,
		blockedUntil,
	};
}

function refusal(select: () => unknown): unknown {
	try {
		select();
	} catch (error) {
		return error;
	}
	throw new Error("expected the pool to refuse");
}

const anthropicRefusal = (accounts: AccountSlot[]) =>
	refusal(() => selectAccount(accounts, { now: NOW, model: model.id }));

async function failedTurn(error: unknown): Promise<AssistantMessage> {
	overrideSdkBoundary({
		query: () => ({
			async *[Symbol.asyncIterator]() {
				yield* [];
				throw error;
			},
			async interrupt() {},
			close() {},
		}),
	});
	return streamAnthropicSubscription(model, { messages: [] }, { cwd: process.cwd() }).result();
}

afterEach(() => resetSdkBoundary());

describe("an all-blocked pool's turn error names every account and the next step (senpi#8286)", () => {
	it("lists two accounts blocked for different reasons over RPC, with the wait step", async () => {
		const failed = await failedTurn(
			anthropicRefusal([account("work", 0, "rate_limit", LIMITED_UNTIL), account("home", 1, "auth_error")]),
		);
		const harness = await createHarness({ persistSession: true, settings: { retry: { enabled: false } } });
		try {
			await harness.session.bindExtensions({});
			harness.setResponses([failed]);
			await harness.session.prompt("hello");
			const lines: string[] = [];
			const runtime = new AgentSessionRuntime(
				harness.session,
				{
					cwd: harness.tempDir,
					agentDir: harness.tempDir,
					authStorage: harness.authStorage,
					settingsManager: harness.settingsManager,
					modelRegistry: harness.modelRegistry,
					modelRuntime: harness.session.modelRuntime,
					resourceLoader: harness.session.resourceLoader,
					diagnostics: [],
				},
				async () => {
					throw new Error("this test does not replace sessions");
				},
			);
			const handler = createRpcConnectionHandler(runtime, {
				writeRaw: (chunk) => lines.push(chunk),
				waitForBackpressure: async () => {},
			});
			await handler.ready;
			await handler.handleInputLine(JSON.stringify({ id: "s", type: "get_state" }));
			const response = lines
				.join("")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { id?: string; data?: { lastProviderDiagnostic?: unknown } })
				.find((record) => record.id === "s");
			await handler.dispose();
			expect(response?.data?.lastProviderDiagnostic).toEqual({
				category: "rate_limit",
				code: "account_pool_blocked",
				evidence: "structured_code",
				resetsAt: LIMITED_UNTIL,
				accountPool: {
					accounts: [
						{ name: "work", reason: "rate_limit", blockedUntil: LIMITED_UNTIL },
						{ name: "home", reason: "auth_error" },
					],
					nextStep: { kind: "wait", resetsAt: LIMITED_UNTIL },
				},
			});
		} finally {
			await harness.cleanup();
		}
	});

	it("asks for a new login, naming every account, when every block is a failed login", () => {
		const diagnostic = anthropicSubscriptionDiagnostic(
			anthropicRefusal([account("work", 0, "auth_error"), account("home", 1, "auth_error")]),
		);
		expect(diagnostic).toMatchObject({ category: "auth", code: "account_pool_auth_blocked" });
		expect(diagnostic?.accountPool?.nextStep).toEqual({ kind: "relogin", accounts: ["work", "home"] });
	});

	it("names the account to unblock when nothing brings the pool back on its own, without parking on it", () => {
		const diagnostic = anthropicSubscriptionDiagnostic(
			anthropicRefusal([account("work", 0, "billing", BILLING_PROBE), account("home", 1, "auth_error")]),
		);
		expect(diagnostic).toMatchObject({ category: "unknown", code: "account_pool_unavailable" });
		expect(diagnostic).not.toHaveProperty("resetsAt");
		expect(diagnostic?.accountPool).toEqual({
			accounts: [
				{ name: "work", reason: "billing", blockedUntil: BILLING_PROBE },
				{ name: "home", reason: "auth_error" },
			],
			nextStep: { kind: "unblock", account: "work" },
		});
	});

	it("lists a Cursor pool's accounts with the wait step for a mixed timed and login block", () => {
		const diagnostic = cursorCliDiagnostic(
			refusal(() =>
				selectCursorAccount(
					[
						{ name: "a", blockReason: "rate_limit", blockedUntil: LIMITED_UNTIL },
						{ name: "b", blockReason: "auth_error" },
					],
					{ now: NOW },
				),
			),
		);
		expect(diagnostic?.accountPool).toEqual({
			accounts: [
				{ name: "a", reason: "rate_limit", blockedUntil: LIMITED_UNTIL },
				{ name: "b", reason: "auth_error" },
			],
			nextStep: { kind: "wait", resetsAt: LIMITED_UNTIL },
		});
	});
});
