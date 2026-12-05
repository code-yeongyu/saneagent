// senpi#5349 / code-yeongyu/oh-my-openagent#12096: bash_input is judged before it is written only when the call is plain
// typing. Every other call reaches a program the guard cannot see and is judged where it runs (senpi#5358). The tool
// only records what it was asked to send.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import { ExecuteToolError } from "../../src/core/extensions/types.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const killGuard = builtinExtensions.find((extension) => extension.id === "kill-guard")?.factory;
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	vi.unstubAllEnvs();
});

function useLocale(locale: { LC_ALL?: string; LC_CTYPE?: string; LANG?: string }): void {
	vi.stubEnv("LC_ALL", locale.LC_ALL ?? "");
	vi.stubEnv("LC_CTYPE", locale.LC_CTYPE ?? "");
	vi.stubEnv("LANG", locale.LANG ?? "");
}

async function send(
	params: Record<string, unknown>,
	sessionEnv?: Record<string, string>,
): Promise<{ blocked: boolean; text: string; sent: number }> {
	if (killGuard === undefined) throw new Error("missing builtin extension: kill-guard");
	let sent = 0;
	const bashInput: AgentTool = {
		name: "bash_input",
		label: "bash_input",
		description: "records bash_input",
		parameters: Type.Object({}, { additionalProperties: true }),
		execute: async () => {
			sent += 1;
			return { content: [{ type: "text", text: "sent" }], details: {} };
		},
	};
	const harness = await createHarness({
		tools: [bashInput],
		extensionFactories: [killGuard],
		...(sessionEnv !== undefined ? { sessionEnv } : {}),
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ uiContext: createTestUiContext() });
	try {
		await harness.session.executeTool("bash_input", { bash_id: "b1", ...params });
		return { blocked: false, text: "", sent };
	} catch (error) {
		if (error instanceof ExecuteToolError && error.code === "blocked")
			return { blocked: true, text: error.message, sent };
		throw error;
	}
}

describe("kill guard on bash_input", () => {
	it.each([
		["a submitted kill line", { input: "kill -9 -1" }],
		["a kill line ended by a line break", { input: "kill -9 -1\n", submit: false }],
		["a kill line submitted with an enter key", { input: "kill -9 -1", submit: false, keys: ["enter"] }],
		["a kill line typed with backspaces", { input: "kilk\x7fl -9 -2\b1" }],
		["a kill line after an allowed one", { input: "echo ok\nkill -9 -1\npartial", submit: false }],
	])("refuses %s before it is written", async (_shape, params) => {
		const outcome = await send(params);

		expect(outcome.blocked).toBe(true);
		expect(outcome.text).toContain("[senpi:kill-guard]");
		expect(outcome.sent).toBe(0);
	});

	it.each([
		["a narrow kill line", { input: "kill 4242" }],
		["unsubmitted text", { input: "kill -9 -1", submit: false }],
		["a line edited with ctrl+a", { input: "ill -9 -1\x01k\n", submit: false }],
		["a line edited with Home", { input: "ill -9 -1\x1b[Hk" }],
		["a line completed with tab", { input: "kil\t -9 -1\n", submit: false }],
		["vim's Escape then a command", { input: "\x1b:wq\r", submit: false }],
		["the escape key", { keys: ["escape"] }],
		["ctrl+z", { keys: ["ctrl+z"] }],
		["history recall", { keys: ["up", "enter"] }],
		["history expansion", { input: "!!" }],
		["text with a ctrl+u", { input: "kill -9 -1", submit: false, keys: ["ctrl+u", "enter"] }],
	])("does not refuse %s", async (_shape, params) => {
		const outcome = await send(params);

		expect(outcome).toEqual({ blocked: false, text: "", sent: 1 });
	});
});

// senpi#5373: under a locale that is not UTF-8, readline with convert-meta reads each byte >= 0x80 as a meta key, so
// "KILL -9 -1" followed by U+20A2 twice (bytes e2 82 a2: M-b) and U+0322 (bytes cc a2: M-L, downcase-word) runs
// `kill -9 -1` while its text names no kill command. The guard cannot know whether the line editor converts, so it
// refuses non-ASCII text and keys there (security contract: fail closed); UTF-8 locales keep judging the text as typed.
// The locale is the PTY shell's: senpi's environment overlaid by the session's caller env (`ctx.sessionEnv`).
describe("kill guard on bash_input under the terminal's locale", () => {
	const metaEdited = "KILL -9 -1\u20a2\u20a2\u0322";
	const metaKeys = { input: "KILL -9 -1", submit: false, keys: ["\u20a2", "\u20a2", "\u0322", "enter"] };

	it.each<[string, Parameters<typeof useLocale>[0], Record<string, string> | undefined, Record<string, unknown>]>([
		["meta-edited text under LC_ALL=C", { LC_ALL: "C" }, undefined, { input: metaEdited }],
		["unsubmitted non-ASCII text under LANG=POSIX", { LANG: "POSIX" }, undefined, { input: "\u00e9", submit: false }],
		["non-ASCII text sent with other keys", { LC_ALL: "C" }, undefined, { input: "\u00e2b", keys: ["escape"] }],
		[
			"meta-edited text when LC_CTYPE=C overrides a UTF-8 LANG",
			{ LC_CTYPE: "C", LANG: "C.UTF-8" },
			undefined,
			{ input: metaEdited },
		],
		["meta-edited text with no locale set", {}, undefined, { input: metaEdited }],
		["meta keys sent as non-ASCII keys under LC_ALL=C", { LC_ALL: "C" }, undefined, metaKeys],
		["a whitespace-padded non-ASCII key under LC_ALL=C", { LC_ALL: "C" }, undefined, { keys: [" \u20a2 "] }],
		[
			"meta-edited text when the session env sets LC_ALL=C",
			{ LANG: "C.UTF-8" },
			{ LC_ALL: "C" },
			{ input: metaEdited },
		],
		["meta keys when the session env sets LANG=C", { LANG: "C.UTF-8" }, { LANG: "C" }, metaKeys],
		["meta-edited text under a malformed UTF-8 name", { LANG: "en_US.UTF-80" }, undefined, { input: metaEdited }],
		[
			"meta-edited text under a locale that only mentions utf8",
			{ LANG: "not-utf8" },
			undefined,
			{ input: metaEdited },
		],
	])("refuses %s before it is written", async (_shape, locale, sessionEnv, params) => {
		useLocale(locale);

		const outcome = await send(params, sessionEnv);

		expect(outcome.blocked).toBe(true);
		expect(outcome.text).toContain("[senpi:kill-guard]");
		expect(outcome.text).toContain("not UTF-8");
		expect(outcome.sent).toBe(0);
	});

	it.each<[string, Parameters<typeof useLocale>[0], Record<string, string> | undefined]>([
		["LANG=en_US.UTF-8", { LANG: "en_US.UTF-8" }, undefined],
		["LANG=UTF-8", { LANG: "UTF-8" }, undefined],
		["LC_ALL=en_US.utf8", { LC_ALL: "en_US.utf8" }, undefined],
		["LANG=de_DE.UTF-8@euro", { LANG: "de_DE.UTF-8@euro" }, undefined],
		["a session env LC_ALL=C.UTF-8 over LC_ALL=C", { LC_ALL: "C" }, { LC_ALL: "C.UTF-8" }],
	])("judges non-ASCII text and keys as typed under %s", async (_shape, locale, sessionEnv) => {
		useLocale(locale);

		expect(await send({ input: metaEdited }, sessionEnv)).toEqual({ blocked: false, text: "", sent: 1 });
		expect(await send(metaKeys, sessionEnv)).toEqual({ blocked: false, text: "", sent: 1 });
		expect((await send({ input: "kill -9 -1 # caf\u00e9" }, sessionEnv)).blocked).toBe(true);
	});

	it("does not refuse ASCII text under LC_ALL=C", async () => {
		useLocale({ LC_ALL: "C" });

		expect(await send({ input: "echo ok" })).toEqual({ blocked: false, text: "", sent: 1 });
	});
});
