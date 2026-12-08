/**
 * senpi#6918 fix-forward: a user's own `ask` (or `deny`) keeps deciding when a later layer adds a preset. Settings merge
 * global rules before the project preset and the CLI preset, so the preset's blanket ask becomes the last match; a
 * tool's `autoApproveAsk` must still not approve the user's ask, a stricter later deny still wins, and Full access
 * collapses the user's ask only when the person chose it (CLI or global), never when a project's settings name it.
 * Covers the tool_call path and the nested dispatch path.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rulesForPreset } from "../../../src/core/extensions/builtin/permission-system/config.ts";
import {
	type DecisionContext,
	decideTarget,
} from "../../../src/core/extensions/builtin/permission-system/decide-target.ts";
import { createDispatchAuthorizer } from "../../../src/core/extensions/builtin/permission-system/dispatch-policy.ts";
import { createLocalEventEmitter } from "../../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import { loadPermissionSettings } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type {
	PermissionPresetLayer,
	PermissionPresetName,
	Ruleset,
} from "../../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

type Action = "ask" | "deny";
type Loaded = {
	readonly staticRuleset: Ruleset;
	readonly preset: PermissionPresetName;
	readonly presetLayer: PermissionPresetLayer;
};
interface Layers {
	readonly user: Action;
	readonly globalPreset?: PermissionPresetName;
	readonly projectPreset?: PermissionPresetName;
	readonly projectRule?: Action;
	readonly cliPreset?: PermissionPresetName;
	readonly cliRule?: Action;
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeJson(path: string, value: Record<string, unknown>): void {
	writeFileSync(path, JSON.stringify(value));
}

function load(layers: Layers): Loaded {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-6918-layers-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeJson(join(agentDir, "settings.json"), {
		...(layers.globalPreset ? { permissionPreset: layers.globalPreset } : {}),
		permission: { thread_close: { "*": layers.user } },
	});
	if (layers.projectPreset || layers.projectRule) {
		mkdirSync(join(projectDir, ".senpi"), { recursive: true });
		writeJson(join(projectDir, ".senpi", "settings.json"), {
			...(layers.projectPreset ? { permissionPreset: layers.projectPreset } : {}),
			...(layers.projectRule ? { permission: { thread_close: layers.projectRule } } : {}),
		});
	}
	const cliRules: Ruleset = layers.cliRule
		? [{ permission: "thread_close", pattern: "*", action: layers.cliRule }]
		: [];
	const settingsManager = SettingsManager.create(projectDir, agentDir);
	return loadPermissionSettings(settingsManager, cliRules, projectDir, layers.cliPreset);
}

function serviceFor(loaded: Loaded, emitter = createLocalEventEmitter()): PermissionService {
	return new PermissionService(loaded.staticRuleset, [], emitter, {
		name: loaded.preset,
		layer: loaded.presetLayer,
	});
}

/** The tool_call path: whether `ask` with autoApproveAsk prompted, and how it settled (a prompt is rejected). */
async function directCall(loaded: Loaded): Promise<{ prompted: boolean; settled: "resolved" | "rejected" }> {
	const emitter = createLocalEventEmitter();
	const service = serviceFor(loaded, emitter);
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
	const service = serviceFor(loaded);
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

const PROMPTED = { prompted: true, settled: "rejected" };
const DENIED = { prompted: false, settled: "rejected" };
const ALLOWED = { prompted: false, settled: "resolved" };

/** A preset rule (as `isPresetRule` sees it) that denies: no shipped preset denies today, so it is built here. */
function presetDenyAfterUserAsk(): Loaded {
	const [presetDeny] = rulesForPreset("ask");
	if (presetDeny === undefined) throw new Error("the ask preset has no rule");
	Object.assign(presetDeny, { permission: "thread_close", action: "deny" });
	const userAsk = { permission: "thread_close", pattern: "*", action: "ask" as const };
	return { staticRuleset: [userAsk, presetDeny], preset: "workspace", presetLayer: "cli" };
}

describe("a user's ask or deny outlives later preset layers (#6918)", () => {
	for (const [layer, layers] of [
		["project preset", { projectPreset: "workspace" }],
		["CLI preset", { cliPreset: "workspace" }],
	] as const) {
		it(`tool_call: a global user ask followed by a ${layer} still prompts`, async () => {
			expect(await directCall(load({ user: "ask", ...layers }))).toEqual(PROMPTED);
		});

		it(`dispatch: a global user ask followed by a ${layer} still asks`, () => {
			expect(nestedCall(load({ user: "ask", ...layers }))).toBe("ask");
		});

		it(`tool_call: a global user deny followed by a ${layer} stays denied without a prompt`, async () => {
			expect(await directCall(load({ user: "deny", ...layers }))).toEqual(DENIED);
		});

		it(`dispatch: a global user deny followed by a ${layer} stays denied`, () => {
			expect(nestedCall(load({ user: "deny", ...layers }))).toBe("deny");
		});
	}
});

describe("a stricter later deny beats a user's ask (#6918)", () => {
	for (const [layer, loaded] of [
		[
			"a project preset with a project deny",
			() => load({ user: "ask", projectPreset: "workspace", projectRule: "deny" }),
		],
		["a CLI preset with a CLI deny", () => load({ user: "ask", cliPreset: "workspace", cliRule: "deny" })],
		["a preset's own deny rule", presetDenyAfterUserAsk],
	] as const) {
		it(`tool_call: a user ask followed by ${layer} is denied without a prompt`, async () => {
			expect(await directCall(loaded())).toEqual(DENIED);
		});

		it(`dispatch: a user ask followed by ${layer} is denied`, () => {
			expect(nestedCall(loaded())).toBe("deny");
		});
	}
});

describe("Full access collapses a user's ask only when the person chose it (#6918)", () => {
	it("tool_call: a project's Full access preset does not silence a global user ask", async () => {
		expect(await directCall(load({ user: "ask", projectPreset: "full-access" }))).toEqual(PROMPTED);
	});

	it("dispatch: a project's Full access preset does not silence a global user ask", () => {
		expect(nestedCall(load({ user: "ask", projectPreset: "full-access" }))).toBe("ask");
	});

	it("a decision whose preset layer is missing never collapses the user's ask (fails closed)", () => {
		const userAsk = { permission: "thread_close", pattern: "*", action: "ask" as const };
		const withoutLayer = {
			staticRuleset: [...rulesForPreset("full-access"), userAsk],
			approved: [],
			preset: "full-access",
			protectedStorePath: undefined,
			identityMatcher: () => undefined,
		} as unknown as DecisionContext;
		const decision = decideTarget(withoutLayer, "thread_close", "t-1", { autoApproveAsk: true });
		expect(decision.action).toBe("ask");
	});

	for (const [layer, layers] of [
		["CLI", { cliPreset: "full-access" }],
		["global", { globalPreset: "full-access" }],
	] as const) {
		it(`tool_call: a ${layer} Full access preset collapses the user's ask to allow`, async () => {
			expect(await directCall(load({ user: "ask", ...layers }))).toEqual(ALLOWED);
		});

		it(`dispatch: a ${layer} Full access preset collapses the user's ask to allow`, () => {
			expect(nestedCall(load({ user: "ask", ...layers }))).toBe("allow");
		});
	}
});
