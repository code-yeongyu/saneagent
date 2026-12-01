/**
 * senpi#7944: a policy-governed session (`open_session.persona.grants`) on the Claude subscription lane. Claude Code
 * loads CLAUDE.md files, skills, agents and plugins through its setting sources and the preset-append prompt appends
 * the cwd's AGENTS.md, so the options the lane hands the SDK must load none of them for a session whose grants omit
 * `context.files` (or `skills` / `extensions.prompt` for the setting sources). An unrestricted session, and one holding
 * every grant, launches as before.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { buildAnthropicSubscriptionQueryOptions } from "../../../src/core/extensions/builtin/anthropic-subscription/options.ts";
import type { AnthropicSubscriptionProviderSettings } from "../../../src/core/extensions/builtin/anthropic-subscription/settings.ts";

const AGENTS_MARKER = "CWD-AGENTS-MARKER-7944";
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function workspace(): { readonly home: string; readonly cwd: string } {
	const home = mkdtempSync(join(tmpdir(), "senpi-7944-claude-"));
	directories.push(home);
	const cwd = join(home, "project");
	mkdirSync(cwd);
	writeFileSync(join(cwd, "AGENTS.md"), `${AGENTS_MARKER}\n`);
	return { home, cwd };
}

const model: Model<Api> = {
	id: "claude-sonnet-4-6",
	name: "claude-sonnet-4-6",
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
const presetAppend: AnthropicSubscriptionProviderSettings = { systemPromptMode: "preset-append" };
const ALL_ENGINE_GRANTS = ["context.files", "skills", "extensions.prompt"];

function launch(sessionGrants: readonly string[] | undefined, providerSettings = presetAppend) {
	const { home, cwd } = workspace();
	return buildAnthropicSubscriptionQueryOptions({
		model,
		context,
		cwd,
		providerSettings,
		authLane: "ambient",
		instructionScope: { agentDirOnly: false, homeDir: home },
		...(sessionGrants === undefined ? {} : { streamOptions: { sessionGrants } }),
	});
}

describe("the Claude subscription lane under a session's grants (senpi#7944)", () => {
	it("grants [] loads no setting source and appends no AGENTS.md; an unrestricted session loads both", () => {
		const unrestricted = launch(undefined);
		const none = launch([]);

		expect(unrestricted.settingSources).toEqual(["user", "project"]);
		expect(JSON.stringify(unrestricted.systemPrompt)).toContain(AGENTS_MARKER);
		expect(none.settingSources).toEqual([]);
		expect(JSON.stringify(none.systemPrompt)).not.toContain(AGENTS_MARKER);
	});

	it.each([
		["context.files alone", ["context.files"]],
		["skills and extensions.prompt without context.files", ["skills", "extensions.prompt"]],
		["context.files without skills", ["context.files", "extensions.prompt"]],
	])("%s loads no setting source", (_case, grants) => {
		expect(launch(grants).settingSources).toEqual([]);
	});

	it("an explicit settingSources list is withheld too", () => {
		expect(launch([], { settingSources: ["user", "project", "local"] }).settingSources).toEqual([]);
	});

	it("context.files keeps the AGENTS.md append; every engine grant keeps the setting sources", () => {
		expect(JSON.stringify(launch(["context.files"]).systemPrompt)).toContain(AGENTS_MARKER);
		expect(launch(ALL_ENGINE_GRANTS).settingSources).toEqual(["user", "project"]);
	});
});
