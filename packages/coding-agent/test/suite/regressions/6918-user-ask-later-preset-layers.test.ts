/**
 * senpi#6918 fix-forward: a user's own `ask` (or `deny`) keeps deciding when a later layer adds a preset. Settings merge
 * global rules before the project preset and the CLI preset, so the preset's blanket ask becomes the last match; a
 * tool's `autoApproveAsk` must still not approve the user's ask. Covers the tool_call path and the nested dispatch path.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchAuthorizer } from "../../../src/core/extensions/builtin/permission-system/dispatch-policy.ts";
import { createLocalEventEmitter } from "../../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import { loadPermissionSettings } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type { PermissionPresetName, Ruleset } from "../../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

type Layer = "project preset" | "CLI preset";
type Loaded = { readonly staticRuleset: Ruleset; readonly preset: PermissionPresetName };

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function load(userAction: "ask" | "deny", layer: Layer): Loaded {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-6918-layers-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ permission: { thread_close: { "*": userAction } } }),
	);
	if (layer === "project preset") {
		mkdirSync(join(projectDir, ".senpi"), { recursive: true });
		writeFileSync(join(projectDir, ".senpi", "settings.json"), JSON.stringify({ permissionPreset: "workspace" }));
	}
	const settingsManager = SettingsManager.create(projectDir, agentDir);
	const cliPreset = layer === "CLI preset" ? "workspace" : undefined;
	const { staticRuleset, preset } = loadPermissionSettings(settingsManager, [], projectDir, cliPreset);
	expect(preset).toBe("workspace");
	return { staticRuleset, preset };
}

/** The tool_call path: whether `ask` with autoApproveAsk prompted, and how it settled (a prompt is rejected). */
async function directCall(loaded: Loaded): Promise<{ prompted: boolean; settled: "resolved" | "rejected" }> {
	const emitter = createLocalEventEmitter();
	const service = new PermissionService(loaded.staticRuleset, [], emitter, loaded.preset);
	let prompted = false;
	emitter.onAsked((pending) => {
		prompted = true;
		service.reply({ requestID: pending.id, reply: "reject" });
	});
	const settled = await service
		.ask(
			{ sessionID: "s", permission: "thread_close", patterns: ["t-1"], always: [], metadata: {} },
			{ autoApproveAsk: true },
		)
		.then(
			() => "resolved" as const,
			() => "rejected" as const,
		);
	service.dispose();
	return { prompted, settled };
}

function nestedCall(loaded: Loaded): string {
	const service = new PermissionService(loaded.staticRuleset, [], createLocalEventEmitter(), loaded.preset);
	const tool = {
		name: "thread_close",
		permissionParser: () => [
			{ permission: "thread_close", patterns: ["t-1"], always: [], autoApproveAsk: true as const },
		],
	};
	const authorizer = createDispatchAuthorizer(
		{ getAllTools: () => [tool] as never },
		() => ({ service, parsers: createBuiltinParserRegistry(), preset: loaded.preset, setupError: null }),
		async () => undefined,
	);
	const action = authorizer.policy(
		{ toolCallId: "c-1", toolName: "thread_close", input: {}, identity: { owner: {}, metadata: "thread_close" } },
		{ cwd: "/", sessionManager: undefined } as never,
	).action;
	service.dispose();
	return action;
}

describe("a user's ask or deny outlives later preset layers (#6918)", () => {
	for (const layer of ["project preset", "CLI preset"] as const) {
		it(`tool_call: a global user ask followed by a ${layer} still prompts`, async () => {
			expect(await directCall(load("ask", layer))).toEqual({ prompted: true, settled: "rejected" });
		});

		it(`dispatch: a global user ask followed by a ${layer} still asks`, () => {
			expect(nestedCall(load("ask", layer))).toBe("ask");
		});

		it(`tool_call: a global user deny followed by a ${layer} stays denied without a prompt`, async () => {
			expect(await directCall(load("deny", layer))).toEqual({ prompted: false, settled: "rejected" });
		});

		it(`dispatch: a global user deny followed by a ${layer} stays denied`, () => {
			expect(nestedCall(load("deny", layer))).toBe("deny");
		});
	}
});
