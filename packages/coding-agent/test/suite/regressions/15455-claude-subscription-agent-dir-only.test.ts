/**
 * omo#15455: an engine confined to its agent directory (`contextFiles.agentDirOnly`) runs a Claude-subscription turn
 * through Claude Code. That launch must not reach the owner's own Claude config (the `user` setting source: its
 * CLAUDE.md, skills and settings), and the preset-append prompt must not pick up the home directory's AGENTS.md.
 * Without the switch both stay as they were.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AnthropicSubscriptionAuthLane,
	buildAnthropicSubscriptionQueryOptions,
} from "../../../src/core/extensions/builtin/anthropic-subscription/options.ts";
import type { AnthropicSubscriptionProviderSettings } from "../../../src/core/extensions/builtin/anthropic-subscription/settings.ts";
import type { InstructionScope } from "../../../src/core/instruction-scope.ts";

const HOME_MARKER = "HOME-AGENTS-MARKER-15455";
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function homeWithWorkspace(): { readonly home: string; readonly workspace: string } {
	const home = mkdtempSync(join(tmpdir(), "senpi-15455-home-"));
	directories.push(home);
	writeFileSync(join(home, "AGENTS.md"), `${HOME_MARKER}\n`);
	const workspace = join(home, "profile", "workspace");
	mkdirSync(workspace, { recursive: true });
	return { home, workspace };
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

function launch(
	providerSettings: AnthropicSubscriptionProviderSettings,
	scope: InstructionScope,
	cwd: string,
	authLane: AnthropicSubscriptionAuthLane = "ambient",
) {
	return buildAnthropicSubscriptionQueryOptions({
		model,
		context,
		cwd,
		providerSettings,
		authLane,
		instructionScope: scope,
	});
}

describe("a Claude-subscription launch under agentDirOnly (omo#15455)", () => {
	const cases: [string, AnthropicSubscriptionProviderSettings, string[], string[]][] = [
		["the default full mode", {}, [], []],
		["preset-append on the ambient lane", { systemPromptMode: "preset-append" }, ["user", "project"], ["project"]],
		["an explicit list naming user", { settingSources: ["user", "local"] }, ["user", "local"], ["local"]],
	];
	it.each(cases)("%s: never loads the user's own Claude settings", (_name, providerSettings, before, confined) => {
		const { home, workspace } = homeWithWorkspace();
		expect(launch(providerSettings, { agentDirOnly: false, homeDir: home }, workspace).settingSources).toEqual(
			before,
		);
		expect(launch(providerSettings, { agentDirOnly: true, homeDir: home }, workspace).settingSources).toEqual(
			confined,
		);
	});

	it("keeps the home directory's AGENTS.md out of the preset-append prompt", () => {
		const { home, workspace } = homeWithWorkspace();
		const presetAppend: AnthropicSubscriptionProviderSettings = { systemPromptMode: "preset-append" };
		const appended = (scope: InstructionScope) => JSON.stringify(launch(presetAppend, scope, workspace).systemPrompt);
		expect(appended({ agentDirOnly: false, homeDir: home })).toContain(HOME_MARKER);
		expect(appended({ agentDirOnly: true, homeDir: home })).not.toContain(HOME_MARKER);
	});
});
