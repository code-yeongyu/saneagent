import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { z } from "zod";
import { contextHost, responseData } from "./rpc-session-context-support.ts";

const USAGE_LIMIT = "You've hit your session limit · resets 3pm";
const USER_SETTINGS = { retry: { enabled: true, baseDelayMs: 1, maxRetries: 0 }, defaultThinkingLevel: "off" };

const UNKNOWN_PROVIDER =
	'400 {"error":{"message":"unknown provider for model primary","type":"invalid_request_error"}}';

function fauxWherePrimaryIsAtItsUsageLimit(primaryError = USAGE_LIMIT) {
	const faux = fauxProvider({
		api: "faux-fallback",
		provider: "faux-fallback",
		models: [{ id: "primary" }, { id: "spare-a" }, { id: "spare-b" }],
	});
	const step: FauxResponseStep = (_context, _options, _state, model) =>
		model.id === "primary"
			? fauxAssistantMessage("", { stopReason: "error", errorMessage: primaryError })
			: fauxAssistantMessage(`answered by ${model.id}`);
	faux.setResponses(Array.from({ length: 12 }, () => step));
	const spare = fauxProvider({
		api: "faux-spare",
		provider: "faux-spare",
		models: [{ id: "spare-a" }, { id: "spare-b" }],
	});
	spare.setResponses(Array.from({ length: 12 }, () => step));
	return { faux, spare };
}

function lastAssistantText(host: Awaited<ReturnType<typeof contextHost>>, sessionId: string): string {
	const records = host.inbox("conn-a").concat(host.inbox("conn-b"));
	const ends = records.filter(
		(record) =>
			record.type === "message_end" &&
			record.sessionId === sessionId &&
			(record as { message?: { role?: string } }).message?.role === "assistant",
	);
	const message = (
		ends.at(-1) as { message?: { content?: Array<{ type: string; text?: string }>; errorMessage?: string } }
	)?.message;
	return message?.errorMessage ?? message?.content?.find((block) => block.type === "text")?.text ?? "";
}

it("runs each session on its own fallback chain from open_session, and leaves the user's settings file untouched", async () => {
	// given
	const { faux, spare } = fauxWherePrimaryIsAtItsUsageLimit();
	await using host = await contextHost({ faux, additionalProviders: [spare.provider], globalSettings: USER_SETTINGS });
	const settingsPath = join(host.agentDir, "settings.json");
	const settingsBefore = await readFile(settingsPath);
	const toA = await host.open("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-a"] } },
	});
	const toB = await host.open("conn-b", {
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-b"] } },
	});

	// when
	await host.prompt("conn-a", String(toA.sessionId), "go");
	await host.prompt("conn-b", String(toB.sessionId), "go");

	// then
	expect(lastAssistantText(host, String(toA.sessionId))).toBe("answered by spare-a");
	expect(lastAssistantText(host, String(toB.sessionId))).toBe("answered by spare-b");
	expect(await readFile(settingsPath)).toEqual(settingsBefore);
}, 120_000);

// senpi#8557 review: the profile's `modelConfigFallback` survives the open_session copy, both ways.
it.each([
	{ profile: true, host: undefined, answer: "answered by spare-a" },
	{ profile: false, host: true, answer: "unknown provider for model primary" },
	{ profile: undefined, host: true, answer: "answered by spare-a" },
])(
	"opens with modelConfigFallback $profile over host $host and ends the turn with: $answer",
	async ({ profile, host, answer }) => {
		// given
		const { faux, spare } = fauxWherePrimaryIsAtItsUsageLimit(UNKNOWN_PROVIDER);
		const globalSettings =
			host === undefined
				? USER_SETTINGS
				: { ...USER_SETTINGS, retry: { ...USER_SETTINGS.retry, modelConfigFallback: host } };
		await using contextHostHandle = await contextHost({
			faux,
			additionalProviders: [spare.provider],
			globalSettings,
		});
		const chain = { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-a"] } };
		const opened = await contextHostHandle.open("conn-a", {
			retryFallback: profile === undefined ? chain : { ...chain, modelConfigFallback: profile },
		});

		// when
		await contextHostHandle.prompt("conn-a", String(opened.sessionId), "go");

		// then
		expect(lastAssistantText(contextHostHandle, String(opened.sessionId))).toContain(answer);
	},
);

it("keeps a session opened without a profile on the host's settings: its usage limit has no chain and fails cleanly", async () => {
	// given
	const { faux, spare } = fauxWherePrimaryIsAtItsUsageLimit();
	await using host = await contextHost({ faux, additionalProviders: [spare.provider], globalSettings: USER_SETTINGS });
	await host.open("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-a"] } },
	});
	const plain = await host.open("conn-b", {});

	// when
	await host.prompt("conn-b", String(plain.sessionId), "go");

	// then
	expect(lastAssistantText(host, String(plain.sessionId))).toContain("faux-fallback account usage limit");
	expect(spare.getCallLog().map((call) => call.modelId)).not.toContain("spare-a");
}, 120_000);

it("refuses a malformed retryFallback instead of opening a session without the chain its caller asked for", async () => {
	await using host = await contextHost();

	const missingFlag = await host.openFailure("conn-a", { retryFallback: { fallbackChains: { a: ["b"] } } });
	const notStrings = await host.openFailure("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: { a: [1] } },
	});

	expect(missingFlag).toContain("retryFallback");
	expect(notStrings).toContain("retryFallback");
	expect(await host.list("conn-a")).toEqual([]);
}, 120_000);

it("keeps the policy a session was created with when a later open attaches with another one", async () => {
	// given
	const { faux, spare } = fauxWherePrimaryIsAtItsUsageLimit();
	await using host = await contextHost({ faux, additionalProviders: [spare.provider], globalSettings: USER_SETTINGS });
	const sessionPath = join(host.scratch, "shared.jsonl");
	const created = await host.open("conn-a", {
		sessionPath,
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-a"] } },
	});
	const attached = await host.open("conn-b", {
		sessionPath,
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-b"] } },
	});

	// when
	await host.prompt("conn-a", String(created.sessionId), "go");

	// then
	expect(attached.sessionId).toBe(created.sessionId);
	expect(lastAssistantText(host, String(created.sessionId))).toBe("answered by spare-a");
}, 120_000);

it("accepts a profile at the documented limits and refuses one past them", async () => {
	// given
	await using host = await contextHost();
	const chainsAtLimit = Object.fromEntries(
		Array.from({ length: 32 }, (_, index) => [
			`p/m${index}`,
			Array.from({ length: 32 }, (_, entry) => `p/f${entry}`),
		]),
	);
	const tooManyChains = { ...chainsAtLimit, "p/extra": ["p/f0"] };
	const tooManyEntries = { "p/m": Array.from({ length: 33 }, (_, entry) => `p/f${entry}`) };
	const longestSelector = `p/${"x".repeat(510)}`;

	// when
	const atLimit = await host.open("conn-a", { retryFallback: { modelFallback: true, fallbackChains: chainsAtLimit } });
	const longest = await host.open("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: { "p/m": [longestSelector] } },
	});
	const chainsRefused = await host.openFailure("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: tooManyChains },
	});
	const entriesRefused = await host.openFailure("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: tooManyEntries },
	});
	const selectorRefused = await host.openFailure("conn-a", {
		retryFallback: { modelFallback: true, fallbackChains: { "p/m": [`${longestSelector}y`] } },
	});

	// then
	expect([typeof atLimit.sessionId, typeof longest.sessionId]).toEqual(["string", "string"]);
	expect(chainsRefused).toContain("at most 32 chains");
	expect(entriesRefused).toContain("at most 32 entries");
	expect(selectorRefused).toContain("retryFallback");
}, 120_000);

it("refuses set_retry_fallback on a host session and never advertises it there: a host session takes its chain from open_session", async () => {
	// given
	const { faux, spare } = fauxWherePrimaryIsAtItsUsageLimit();
	await using host = await contextHost({ faux, additionalProviders: [spare.provider], globalSettings: USER_SETTINGS });
	const settingsBefore = await readFile(join(host.agentDir, "settings.json"));
	const session = await host.open("conn-a", {});

	// when
	const info = responseData(await host.send("conn-a", { type: "get_protocol_info" }));
	const refused = await host.send("conn-a", {
		type: "set_retry_fallback",
		sessionId: String(session.sessionId),
		retryFallback: { modelFallback: true, fallbackChains: { "faux-fallback/primary": ["faux-spare/spare-a"] } },
	} as unknown as Parameters<typeof host.send>[1]);
	await host.prompt("conn-a", String(session.sessionId), "go");

	// then
	expect(z.array(z.string()).parse(info.capabilities)).not.toContain("retry_fallback_command");
	expect(refused?.success).toBe(false);
	expect(lastAssistantText(host, String(session.sessionId))).toContain("faux-fallback account usage limit");
	expect(await readFile(join(host.agentDir, "settings.json"))).toEqual(settingsBefore);
}, 120_000);
