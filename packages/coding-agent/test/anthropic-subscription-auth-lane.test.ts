import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type Context,
	type CredentialStore,
	InMemoryCredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { afterEach, assert, describe, expect, it } from "vitest";
import { subscribeProviderAccountEvents } from "../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import {
	type AccountSlot,
	type AnthropicSubscriptionCredential,
	addAccount,
	emptyCredential,
} from "../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	DEFAULT_AFFINITY_KEY,
	rendezvousOrder,
} from "../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import {
	overrideAuthLaneBoundary,
	resetAuthLaneBoundary,
} from "../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import {
	type Options,
	overrideSdkBoundary,
	resetSdkBoundary,
	type SDKMessage,
	type SDKUserMessage,
	type SdkQuery,
	type SdkQueryHandle,
} from "../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import {
	closeSession,
	getSession,
	isCurrentGeneration,
	resetSessionRegistryBoundary,
} from "../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { cliAccountOf, cliLaneEnv, cliSlot } from "./support/claude-cli-test-slots.ts";

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const context: Context = { messages: [] };
const providerId = "anthropic-subscription";
const originalAgentDir = process.env.SENPI_CODING_AGENT_DIR;
const temporaryDirectories: string[] = [];
const residentSessionIds = new Set<string>();

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "senpi-anthropic-subscription-auth-lane-"));
	temporaryDirectories.push(directory);
	return directory;
}

function queryCapturing(captured: Options[]): SdkQuery {
	return (input) => {
		if (!input.options) throw new Error("SDK query options are required");
		captured.push(input.options);
		const handle: SdkQueryHandle = {
			async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
				yield {
					type: "result",
					subtype: "success",
					result: "ok",
				} as SDKMessage;
			},
			async interrupt() {},
			close() {},
		};
		return handle;
	};
}

async function storeWith(...credentials: AccountSlot[]): Promise<CredentialStore> {
	const store = new InMemoryCredentialStore();
	await store.modify(providerId, async () =>
		credentials.reduce<AnthropicSubscriptionCredential>(
			(credential, slot) => addAccount(credential, slot),
			emptyCredential(),
		),
	);
	return store;
}

function managedEnvironment(): NodeJS.ProcessEnv {
	return {
		PATH: "/usr/bin",
		ANTHROPIC_API_KEY: "parent-api-key",
		ANTHROPIC_AUTH_TOKEN: "parent-auth-token",
		ANTHROPIC_BASE_URL: "https://gateway.invalid",
		CLAUDE_CODE_OAUTH_TOKEN: "parent-oauth-token",
		CLAUDE_CODE_USE_BEDROCK: "1",
		CLAUDE_CODE_USE_VERTEX: "1",
		SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_MODE: "untrusted",
		SENPI_SEED: "parent-seed",
		...cliLaneEnv(),
	};
}

function configureAuth(
	store: CredentialStore,
	environment: NodeJS.ProcessEnv,
	agentDir = temporaryDirectory(),
	tokenInjection?: string,
): void {
	process.env.SENPI_CODING_AGENT_DIR = agentDir;
	if (tokenInjection) {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ claudeSdkOauthProvider: { tokenInjection } }));
	}
	overrideAuthLaneBoundary({
		createStore: () => store,
		env: () => environment,
		getAgentDir: () => agentDir,
	});
}

afterEach(() => {
	for (const sessionId of residentSessionIds) closeSession(sessionId, "test_cleanup");
	residentSessionIds.clear();
	resetSessionRegistryBoundary();
	resetSdkBoundary();
	resetAuthLaneBoundary();
	if (originalAgentDir === undefined) delete process.env.SENPI_CODING_AGENT_DIR;
	else process.env.SENPI_CODING_AGENT_DIR = originalAgentDir;
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

type CloseTrackedQuery = SdkQueryHandle & { closes: number };

function finiteAttempt(outcome: "success" | "failure" | "visible-failure"): CloseTrackedQuery {
	const query: CloseTrackedQuery = {
		closes: 0,
		async *[Symbol.asyncIterator]() {
			if (outcome === "visible-failure") {
				yield {
					type: "stream_event",
					event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
				} as SDKMessage;
				yield {
					type: "stream_event",
					event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
				} as SDKMessage;
			}
			if (outcome !== "success") {
				yield {
					type: "result",
					subtype: "error_during_execution",
					errors: ["rate_limit"],
				} as unknown as SDKMessage;
				return;
			}
			yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
		},
		async interrupt() {},
		close() {
			query.closes++;
		},
	};
	return query;
}

class FailoverResidentQuery implements SdkQueryHandle, AsyncIterator<SDKMessage> {
	closes = 0;
	private readonly outcome: "success" | "failure" | "visible-failure";
	private readonly onPrompt: (() => void) | undefined;
	private readonly queued: SDKMessage[] = [];
	private readonly readers: Array<(value: IteratorResult<SDKMessage>) => void> = [];

	constructor(
		prompt: AsyncIterable<SDKUserMessage>,
		outcome: "success" | "failure" | "visible-failure",
		onPrompt?: () => void,
	) {
		this.outcome = outcome;
		this.onPrompt = onPrompt;
		void this.consume(prompt);
	}

	[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
		return this;
	}

	next(): Promise<IteratorResult<SDKMessage>> {
		const value = this.queued.shift();
		if (value) return Promise.resolve({ value, done: false });
		return new Promise((resolve) => this.readers.push(resolve));
	}

	async interrupt(): Promise<void> {}

	close(): void {
		this.closes++;
		for (const reader of this.readers.splice(0)) reader({ value: undefined, done: true });
	}

	private emit(message: SDKMessage): void {
		const reader = this.readers.shift();
		if (reader) reader({ value: message, done: false });
		else this.queued.push(message);
	}

	private async consume(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
		for await (const message of prompt) {
			this.onPrompt?.();
			const uuid = message.uuid ?? "submitted";
			this.emit({ ...message, uuid, isReplay: true } as SDKMessage);
			if (this.outcome === "visible-failure") {
				this.emit({
					type: "stream_event",
					event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
					uuid: "stream-start",
					session_id: message.session_id,
				} as unknown as SDKMessage);
				this.emit({
					type: "stream_event",
					event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
					uuid: "stream-delta",
					session_id: message.session_id,
				} as unknown as SDKMessage);
			}
			if (this.outcome !== "success") {
				this.emit({
					type: "result",
					subtype: "error_during_execution",
					errors: ["rate_limit"],
					user_message_uuid: uuid,
					uuid: "failed-result",
					session_id: message.session_id,
				} as unknown as SDKMessage);
				continue;
			}
			this.emit({
				type: "assistant",
				message: { id: "assistant", type: "message", role: "assistant", content: [] },
				parent_tool_use_id: null,
				uuid: "assistant-success",
				session_id: message.session_id,
			} as unknown as SDKMessage);
			this.emit({
				type: "result",
				subtype: "success",
				result: "ok",
				user_message_uuid: uuid,
				uuid: "success-result",
				session_id: message.session_id,
			} as unknown as SDKMessage);
		}
	}
}

describe("Claude SDK OAuth auth lanes", () => {
	it("injects an env OAuth token and strips higher-precedence API-key sources", async () => {
		const store = await storeWith();
		const captured: Options[] = [];
		configureAuth(store, managedEnvironment(), undefined, "oauth-slots");
		overrideSdkBoundary({ query: queryCapturing(captured) });

		await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

		expect(captured).toHaveLength(1);
		expect(captured[0]?.env).toMatchObject({ PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "parent-oauth-token" });
		expect(captured[0]?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
		expect(captured[0]?.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
		expect(captured[0]?.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
		expect(captured[0]?.env).not.toHaveProperty("CLAUDE_CODE_USE_BEDROCK");
		expect(captured[0]?.env).not.toHaveProperty("CLAUDE_CODE_USE_VERTEX");
	});

	// senpi#1195: Claude Code prefers a host key or bearer over the claude.ai login, so the ambient lane would bill it.
	it("hands the ambient lane the host environment minus SENPI_* and the host API and gateway auth", async () => {
		const captured: Options[] = [];
		const { CLAUDE_CODE_OAUTH_TOKEN: _oauthToken, ...ambientEnvironment } = managedEnvironment();
		configureAuth(
			new InMemoryCredentialStore(),
			{ ...ambientEnvironment, ANTHROPIC_CUSTOM_HEADERS: "x-gateway-key: parent-header" },
			undefined,
			"ambient",
		);
		overrideSdkBoundary({ query: queryCapturing(captured) });

		await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

		expect(captured).toHaveLength(1);
		expect(captured[0]?.env).toBeDefined();
		expect(captured[0]?.env?.PATH).toBe("/usr/bin");
		expect(captured[0]?.env?.CLAUDE_CODE_USE_BEDROCK).toBe("1");
		expect(captured[0]?.env?.CLAUDE_CODE_USE_VERTEX).toBe("1");
		for (const name of [
			"ANTHROPIC_API_KEY",
			"ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_BASE_URL",
			"ANTHROPIC_CUSTOM_HEADERS",
		]) {
			expect(captured[0]?.env).not.toHaveProperty(name);
		}
		expect(captured[0]?.env).not.toHaveProperty("SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_MODE");
		expect(captured[0]?.env).not.toHaveProperty("SENPI_SEED");
	});

	it("writes a private Claude config directory with the CLI OAuth schema for an env token account", async () => {
		const agentDir = temporaryDirectory();
		const store = await storeWith();
		const captured: Options[] = [];
		configureAuth(store, { ...managedEnvironment(), CLAUDE_CODE_OAUTH_TOKEN: "config-access" }, agentDir);
		overrideSdkBoundary({ query: queryCapturing(captured) });

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ claudeSdkOauthProvider: { tokenInjection: "config-dir" } }),
		);

		await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

		const configDir = join(agentDir, "anthropic-subscription-accounts", "env");
		expect(captured[0]?.env?.CLAUDE_CONFIG_DIR).toBe(configDir);
		expect(captured[0]?.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
		expect(statSync(configDir).mode & 0o777).toBe(0o700);
		expect(JSON.parse(readFileSync(join(configDir, ".credentials.json"), "utf8"))).toEqual({
			claudeAiOauth: {
				accessToken: "config-access",
				refreshToken: "",
				expiresAt: expect.any(Number),
				scopes: expect.arrayContaining(["user:inference", "user:sessions:claude_code"]),
			},
		});
	});

	for (const lane of ["oauth-slots", "config-dir", "ambient"] as const) {
		it(`scrubs every SENPI_* variable on the ${lane} auth lane while preserving non-SENPI inheritance`, async () => {
			const store = new InMemoryCredentialStore();
			const captured: Options[] = [];
			const { CLAUDE_CODE_OAUTH_TOKEN: oauthToken, ...ambientEnvironment } = managedEnvironment();
			const environment =
				lane === "ambient" ? ambientEnvironment : { ...ambientEnvironment, CLAUDE_CODE_OAUTH_TOKEN: oauthToken };
			configureAuth(store, environment, undefined, lane === "ambient" ? undefined : lane);
			overrideSdkBoundary({ query: queryCapturing(captured) });

			await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

			expect(captured).toHaveLength(1);
			const env = captured[0]?.env ?? {};
			for (const key of Object.keys(env)) {
				expect(key.startsWith("SENPI_")).toBe(false);
			}
			expect(env).not.toHaveProperty("SENPI_CLAUDE_SDK_OAUTH_SYSTEM_PROMPT_MODE");
			expect(env).not.toHaveProperty("SENPI_SEED");
			expect(env.PATH).toBe("/usr/bin");
		});
	}

	it("serves the stored account order ahead of HRW (senpi#3591)", async () => {
		const accounts = [cliSlot("A"), cliSlot("B")];
		const hrwLast = rendezvousOrder(DEFAULT_AFFINITY_KEY, accounts).at(-1)?.name;
		const store = await storeWith(...accounts);
		configureAuth(store, managedEnvironment(), undefined, "oauth-slots");
		await store.modify(providerId, async (current) =>
			current?.type === "oauth" && hrwLast !== undefined ? { ...current, order: [hrwLast] } : current,
		);
		const captured: Options[] = [];
		overrideSdkBoundary({ query: queryCapturing(captured) });

		await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

		expect(cliAccountOf(captured[0]?.env)).toBe(hrwLast);
	});

	// senpi#7197: another test can allocate generations before this one.
	it("transfers resident-query ownership on failover and fences the discarded generation", async () => {
		const store = await storeWith(cliSlot("A"), cliSlot("B"));
		configureAuth(store, managedEnvironment(), undefined, "oauth-slots");
		await store.modify(providerId, async (current) =>
			current?.type === "oauth" ? { ...current, pinned: "A" } : current,
		);
		const queries: CloseTrackedQuery[] = [];
		const sessionId = "resident-failover";
		let discardedGeneration: number | undefined;
		overrideSdkBoundary({
			query: ({ prompt, options }) => {
				const outcome = cliAccountOf(options?.env) === "A" ? "failure" : "success";
				const query =
					options?.extraArgs?.["replay-user-messages"] === "" && typeof prompt !== "string"
						? new FailoverResidentQuery(prompt, outcome, () => {
								if (outcome === "failure") discardedGeneration = getSession(sessionId)?.generation;
							})
						: finiteAttempt(outcome);
				queries.push(query);
				return query;
			},
		});
		residentSessionIds.add(sessionId);

		const result = await streamAnthropicSubscription(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{ cwd: process.cwd(), sessionId, streamKind: "main" },
		).result();

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
		expect(queries).toHaveLength(2);
		expect(queries[0]?.closes).toBe(1);
		expect(queries[1]?.closes).toBe(0);
		const replacement = getSession(sessionId);
		assert.isDefined(discardedGeneration);
		assert.isDefined(replacement);
		expect(isCurrentGeneration(sessionId, discardedGeneration)).toBe(false);
		expect(replacement.generation).toBeGreaterThan(discardedGeneration);
		expect(isCurrentGeneration(sessionId, replacement.generation)).toBe(true);
		expect(replacement.query).toBe(queries[1]);
		expect(replacement.accountName).not.toBe("A");
	});

	it("discards a failed resident query without retrying after a visible delta", async () => {
		const store = await storeWith(cliSlot("A"), cliSlot("B"));
		configureAuth(store, managedEnvironment(), undefined, "oauth-slots");
		await store.modify(providerId, async (current) =>
			current?.type === "oauth" ? { ...current, pinned: "A" } : current,
		);
		const queries: CloseTrackedQuery[] = [];
		overrideSdkBoundary({
			query: ({ prompt, options }) => {
				const query =
					options?.extraArgs?.["replay-user-messages"] === "" && typeof prompt !== "string"
						? new FailoverResidentQuery(prompt, "visible-failure")
						: finiteAttempt("visible-failure");
				queries.push(query);
				return query;
			},
		});
		const sessionId = "resident-visible-failure";
		residentSessionIds.add(sessionId);

		const result = await streamAnthropicSubscription(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{ cwd: process.cwd(), sessionId, streamKind: "main" },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "partial" })]);
		expect(queries).toHaveLength(1);
		expect(queries[0]?.closes).toBe(1);
		expect(getSession(sessionId)).toBeUndefined();
	});

	it("fails over from a rejected sign-in before the first delta without surfacing an OAuth error", async () => {
		const store = await storeWith(cliSlot("A"), cliSlot("B"));
		const captured: Options[] = [];
		const { CLAUDE_CODE_OAUTH_TOKEN: _oauthToken, ...environment } = managedEnvironment();
		configureAuth(store, environment, undefined, "oauth-slots");
		await store.modify(providerId, async (current) =>
			current?.type === "oauth" ? { ...current, pinned: "A" } : current,
		);
		const served = queryCapturing(captured);
		overrideSdkBoundary({
			query: (input) => {
				if (cliAccountOf(input.options?.env) === "A")
					throw new Error("Failed to authenticate. API Error: 401 (authentication_failed)");
				return served(input);
			},
		});
		const accountEvents: Array<Record<string, unknown>> = [];
		const unsubscribe = subscribeProviderAccountEvents((event) => accountEvents.push(event));

		try {
			const result = await streamAnthropicSubscription(model, context, { cwd: process.cwd() }).result();

			expect(result.content).toEqual([{ type: "text", text: "ok" }]);
			expect(captured.map((options) => cliAccountOf(options.env))).toEqual(["B"]);
			const credential = (await store.read(providerId)) as AnthropicSubscriptionCredential;
			expect(credential.accounts?.find((account) => account.name === "A")).toMatchObject({
				blockReason: "auth_error",
			});
			expect(accountEvents).toEqual([
				{ type: "accounts_changed", provider: providerId },
				{ type: "failover", provider: providerId, from: "A", to: "B", reason: "auth_error" },
			]);
		} finally {
			unsubscribe();
		}
	});
});
