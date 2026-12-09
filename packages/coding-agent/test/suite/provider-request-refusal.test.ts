import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	applyRetryFallbackProfile,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { ProviderRequestRefusedError } from "../../src/core/extensions/index.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

// omo#10378: an extension that holds provider calls to a policy refuses one at the final dispatch point, the
// `before_provider_request` hook every turn, retry and in-session fallback goes through. The providers run senpi's
// real Chat Completions adapter, so the hook fires where it does in production; only the network is stubbed.

const USAGE_LIMIT = "You've hit your session limit · resets 3pm";
const SETTINGS = { retry: { enabled: true, baseDelayMs: 1, maxRetries: 0 }, defaultThinkingLevel: "off" };
const HOSTS = { "primary.refusal.test": "faux-refusal", "spare.refusal.test": "faux-spare" } as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
	vi.unstubAllGlobals();
	while (cleanups.length > 0) cleanups.pop()?.();
});

interface Policy {
	readonly refused: Set<string>;
	throwPlainError: boolean;
	readonly seenProviders: string[];
}

function completionStream(text: string): Response {
	const chunks = [
		{
			id: "c1",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: text } }],
		},
		{ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	];
	const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function stubNetwork(primaryFails: boolean): string[] {
	const answered: string[] = [];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const provider = HOSTS[url.hostname as keyof typeof HOSTS];
		const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
		answered.push(`${provider}/${body.model}`);
		if (primaryFails && provider === "faux-refusal")
			return new Response(JSON.stringify({ error: { message: USAGE_LIMIT, type: "rate_limit_error" } }), {
				status: 429,
				headers: { "content-type": "application/json" },
			});
		return completionStream(`answered by ${body.model}`);
	});
	return answered;
}

async function sessionWithPolicy(options: { primaryFails: boolean }): Promise<{
	session: AgentSession;
	policy: Policy;
	answered: string[];
}> {
	const dir = join(tmpdir(), `senpi-provider-refusal-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), `${JSON.stringify(SETTINGS, null, 2)}\n`);
	const auth = AuthStorage.inMemory();
	const modelRuntime = await ModelRuntime.create({ credentials: auth, modelsPath: join(dir, "models.json") });
	for (const [host, provider] of Object.entries(HOSTS)) {
		modelRuntime.registerProvider(provider, {
			baseUrl: `http://${host}/v1`,
			apiKey: "test-key",
			api: "openai-completions",
			models: [
				{
					id: provider === "faux-spare" ? "spare" : "primary",
					name: provider,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4_096,
				},
			],
		});
	}
	const answered = stubNetwork(options.primaryFails);
	const policy: Policy = { refused: new Set(), throwPlainError: false, seenProviders: [] };
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		resourceLoaderOptions: {
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				(pi) => {
					pi.on("before_provider_request", (event) => {
						const provider = event.model?.provider ?? "<none>";
						policy.seenProviders.push(provider);
						if (policy.throwPlainError) throw new Error("an ordinary handler failure");
						if (policy.refused.has(provider))
							throw new ProviderRequestRefusedError(`provider ${provider} is not allowed`);
					});
				},
			],
		},
	});
	applyRetryFallbackProfile(services.settingsManager, {
		modelFallback: true,
		fallbackChains: { "faux-refusal/primary": ["faux-spare/spare"] },
	});
	const primary = services.modelRegistry.find("faux-refusal", "primary");
	if (primary === undefined) throw new Error("primary model missing");
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(),
		model: primary,
	});
	await session.bindExtensions({});
	cleanups.push(() => {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	return { session, policy, answered };
}

function lastAssistant(session: AgentSession): { text: string; stopReason?: string; errorMessage?: string } {
	const assistant = session.messages.filter((message) => message.role === "assistant").at(-1) as
		| { content?: Array<{ type: string; text?: string }>; stopReason?: string; errorMessage?: string }
		| undefined;
	return {
		text: assistant?.content?.find((block) => block.type === "text" && block.text)?.text ?? "",
		...(assistant?.stopReason === undefined ? {} : { stopReason: assistant.stopReason }),
		...(assistant?.errorMessage === undefined ? {} : { errorMessage: assistant.errorMessage }),
	};
}

it("#given a handler that refuses every provider of the chain #when the session prompts #then no request is sent and the turn ends with the refusal", async () => {
	// given
	const { session, policy, answered } = await sessionWithPolicy({ primaryFails: false });
	policy.refused.add("faux-refusal");
	policy.refused.add("faux-spare");

	// when
	await session.prompt("go");

	// then
	expect(answered).toEqual([]);
	expect(policy.seenProviders).toEqual(["faux-refusal", "faux-spare"]);
	expect(lastAssistant(session)).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("provider faux-spare is not allowed"),
	});
}, 30_000);

it("#given a policy narrowed after a turn ran #when the next prompt goes out #then the refused request is never sent and the turn moves to the listed fallback", async () => {
	// given
	const { session, policy, answered } = await sessionWithPolicy({ primaryFails: false });
	await session.prompt("first");
	expect(lastAssistant(session).text).toBe("answered by primary");

	// when
	policy.refused.add("faux-refusal");
	await session.prompt("second");

	// then
	expect(answered).toEqual(["faux-refusal/primary", "faux-spare/spare"]);
	expect(policy.seenProviders).toEqual(["faux-refusal", "faux-refusal", "faux-spare"]);
	expect(lastAssistant(session).text).toBe("answered by spare");
}, 30_000);

it("#given a fallback chain whose spare provider is refused #when the primary hits a usage limit #then the fallback request is refused before it is sent", async () => {
	// given
	const { session, policy, answered } = await sessionWithPolicy({ primaryFails: true });
	policy.refused.add("faux-spare");

	// when
	await session.prompt("go");

	// then
	expect(answered).toEqual(["faux-refusal/primary"]);
	expect(policy.seenProviders).toEqual(["faux-refusal", "faux-spare"]);
	expect(lastAssistant(session).errorMessage).toContain("provider faux-spare is not allowed");
}, 30_000);

it("#given a handler that throws an ordinary error #when the session prompts #then the request is still sent", async () => {
	// given
	const { session, policy, answered } = await sessionWithPolicy({ primaryFails: false });
	policy.throwPlainError = true;

	// when
	await session.prompt("go");

	// then
	expect(answered).toEqual(["faux-refusal/primary"]);
	expect(lastAssistant(session).text).toBe("answered by primary");
}, 30_000);
