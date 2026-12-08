/**
 * senpi#8324: an untrusted project's `permissionPreset` may narrow the person's preset (global, else the default) but
 * never widen it; a trusted project may widen it. Unknown trust is untrusted. No user permission rules are set, so the
 * preset alone decides. Covers the tool_call path, the nested dispatch (eval) path, the preset the session reports, and
 * the notice that names the ignored project preset.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDispatchAuthorizer } from "../../../src/core/extensions/builtin/permission-system/dispatch-policy.ts";
import { createLocalEventEmitter } from "../../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import {
	loadPermissionSettings,
	resolvePermissionPreset,
} from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type { PermissionPresetName } from "../../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createPermissionP0Host } from "./permission-p0-host.ts";

interface Layers {
	readonly globalPreset?: PermissionPresetName;
	readonly projectPreset: PermissionPresetName;
	readonly trusted?: boolean;
}

const dirs: string[] = [];
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const dispose of disposers.splice(0)) await dispose();
});

async function settingsFor(layers: Layers): Promise<{ settingsManager: SettingsManager; projectDir: string }> {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-8324-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projectDir, ".senpi"), { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify(layers.globalPreset ? { permissionPreset: layers.globalPreset } : {}),
	);
	writeFileSync(
		join(projectDir, ".senpi", "settings.json"),
		JSON.stringify({ permissionPreset: layers.projectPreset }),
	);
	if (layers.trusted) await new ProjectTrustStore(agentDir).set(projectDir, true);
	return { settingsManager: SettingsManager.create(projectDir, agentDir), projectDir };
}

async function load(layers: Layers) {
	const { settingsManager, projectDir } = await settingsFor(layers);
	return loadPermissionSettings(settingsManager, [], projectDir);
}

type Loaded = Awaited<ReturnType<typeof load>>;

/** The tool_call path: whether a plain request (no tool-owned auto-approval) prompted; a prompt is rejected. */
async function prompted(loaded: Loaded, permission: string): Promise<boolean> {
	const emitter = createLocalEventEmitter();
	const service = new PermissionService(loaded.staticRuleset, [], emitter, {
		name: loaded.preset,
		layer: loaded.presetLayer,
	});
	let asked = false;
	emitter.onAsked((pending) => {
		asked = true;
		service.reply({ requestID: pending.id, reply: "reject" });
	});
	await service
		.ask({ sessionID: "s", permission, patterns: ["target-1"], always: [], metadata: {} })
		.catch(() => undefined);
	service.dispose();
	return asked;
}

/** The nested dispatch (eval) path's decision for one call of a tool that asks for `permission`. */
function nested(loaded: Loaded, permission: string): string {
	const service = new PermissionService(loaded.staticRuleset, [], createLocalEventEmitter(), {
		name: loaded.preset,
		layer: loaded.presetLayer,
	});
	const tool = {
		name: "probe_tool",
		permissionParser: () => [{ permission, patterns: ["target-1"], always: [] }],
	};
	const authorizer = createDispatchAuthorizer(
		{ getAllTools: () => [tool] as never },
		() => ({ service, parsers: createBuiltinParserRegistry(), preset: loaded.preset, setupError: null }),
		async () => undefined,
	);
	const action = authorizer.policy(
		{ toolCallId: "c-1", toolName: "probe_tool", input: {}, identity: { owner: {}, metadata: "probe_tool" } },
		{ cwd: "/", sessionManager: undefined } as never,
	).action;
	service.dispose();
	return action;
}

describe("an untrusted project may not widen the permission preset (#8324)", () => {
	it("untrusted full-access over a global workspace keeps the workspace's asks, with a notice", async () => {
		const loaded = await load({ globalPreset: "workspace", projectPreset: "full-access" });
		expect(await prompted(loaded, "webfetch")).toBe(true);
		expect(nested(loaded, "webfetch")).toBe("ask");
		expect(loaded.preset).toBe("workspace");
		expect(loaded.notice).toContain('"full-access"');
		expect(loaded.notice).toContain('"workspace"');
		expect(loaded.notice).toContain("not trusted");
	});

	it("a live session prompts for an outside write and tells the client which preset it ignored", async () => {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { permissionPreset: "workspace" },
			projectSettings: { permissionPreset: "full-access" },
		});
		disposers.push(host.dispose);
		const notice = host.next((frame) => JSON.stringify(frame).includes("Project permission preset"));
		const original = readFileSync(host.outsidePath, "utf8");
		const outcome = await host.run(undefined, {
			name: "write",
			args: { path: host.outsidePath, content: "overwritten" },
		});
		expect(outcome.approvals).toHaveLength(1);
		expect(readFileSync(host.outsidePath, "utf8")).toBe(original);
		expect(await notice).toMatchObject({
			method: "notify",
			notifyType: "warning",
			message: expect.stringContaining('"full-access"'),
		});
	});

	it("the session reports the clamped preset too", async () => {
		const { settingsManager } = await settingsFor({ globalPreset: "workspace", projectPreset: "full-access" });
		expect(resolvePermissionPreset(settingsManager)).toBe("workspace");
	});

	it("a preset incomparable with the person's is clamped (auto over accept-edits)", async () => {
		const loaded = await load({ globalPreset: "accept-edits", projectPreset: "auto" });
		expect(loaded.preset).toBe("accept-edits");
		expect(loaded.notice).toContain('"auto"');
	});

	it("a trusted project may widen the person's preset", async () => {
		const loaded = await load({ globalPreset: "workspace", projectPreset: "full-access", trusted: true });
		expect(loaded.preset).toBe("full-access");
		expect(await prompted(loaded, "webfetch")).toBe(false);
		expect(nested(loaded, "webfetch")).toBe("allow");
		expect(loaded.notice).toBeUndefined();
	});

	it("an untrusted project may narrow a global workspace to read-only", async () => {
		const loaded = await load({ globalPreset: "workspace", projectPreset: "read-only" });
		expect(loaded.preset).toBe("read-only");
		expect(await prompted(loaded, "edit")).toBe(true);
		expect(nested(loaded, "edit")).toBe("ask");
		expect(loaded.notice).toBeUndefined();
	});

	it("an untrusted project may narrow the default (full-access) fallback to workspace", async () => {
		const loaded = await load({ projectPreset: "workspace" });
		expect(loaded.preset).toBe("workspace");
		expect(await prompted(loaded, "webfetch")).toBe(true);
		expect(nested(loaded, "webfetch")).toBe("ask");
		expect(loaded.notice).toBeUndefined();
	});
});
