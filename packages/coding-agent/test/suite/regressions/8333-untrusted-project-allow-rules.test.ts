/**
 * senpi#8333: an untrusted project's own `permission` rules may only narrow what runs without a prompt. Its `allow` rules
 * are ignored, with a notice naming them; its `ask` and `deny` rules still apply. A trusted project keeps every rule.
 * Unknown trust (no saved decision) is untrusted, and so is a saved "not trusted" decision. Covers the tool_call path,
 * the nested dispatch (eval) path, and a live session.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { disabled, fromConfig } from "../../../src/core/extensions/builtin/permission-system/config.ts";
import { createDispatchAuthorizer } from "../../../src/core/extensions/builtin/permission-system/dispatch-policy.ts";
import { evaluate } from "../../../src/core/extensions/builtin/permission-system/evaluate.ts";
import { createLocalEventEmitter } from "../../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import { loadPermissionSettings } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type { PermissionConfig } from "../../../src/core/extensions/builtin/permission-system/types.ts";
import { FileSettingsStorage, SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createPermissionP0Host } from "./permission-p0-host.ts";

interface Layers {
	readonly global: Record<string, unknown>;
	readonly projectRules: PermissionConfig;
	readonly projectPreset?: string;
	readonly cli?: PermissionConfig;
	/** The decision saved for the folder; undefined leaves none, which is untrusted. */
	readonly saved?: boolean;
	/** Build the manager through `fromStorage` with this decision (omitted = none given) instead of `create`. */
	readonly fromStorage?: { readonly projectTrusted?: boolean };
}

const dirs: string[] = [];
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const dispose of disposers.splice(0)) await dispose();
});

async function load(layers: Layers) {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-8333-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projectDir, ".senpi"), { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(layers.global));
	writeFileSync(
		join(projectDir, ".senpi", "settings.json"),
		JSON.stringify({ permission: layers.projectRules, permissionPreset: layers.projectPreset }),
	);
	if (layers.saved !== undefined) await new ProjectTrustStore(agentDir).set(projectDir, layers.saved);
	const manager = layers.fromStorage
		? SettingsManager.fromStorage(new FileSettingsStorage(projectDir, agentDir), layers.fromStorage)
		: SettingsManager.create(projectDir, agentDir);
	return loadPermissionSettings(manager, layers.cli ? fromConfig(layers.cli) : [], projectDir);
}

type Loaded = Awaited<ReturnType<typeof load>>;

const userBashAsk = { permissionPreset: "workspace", permission: { bash: "ask" } };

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

/** The nested dispatch (eval) path's decision for one call of a tool that asks for `permission` on `target`. */
function nested(loaded: Loaded, permission: string, target = "target-1"): string {
	const service = new PermissionService(loaded.staticRuleset, [], createLocalEventEmitter(), {
		name: loaded.preset,
		layer: loaded.presetLayer,
	});
	const tool = {
		name: "probe_tool",
		permissionParser: () => [{ permission, patterns: [target], always: [] }],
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

describe("an untrusted project's permission rules may only narrow (#8333)", () => {
	it("an untrusted project's bash allow over a user ask still prompts, with a notice naming it", async () => {
		const loaded = await load({ global: userBashAsk, projectRules: { bash: "allow" } });
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(nested(loaded, "bash")).toBe("ask");
		expect(loaded.notice).toContain("bash");
		expect(loaded.notice).toContain("not trusted");
	});

	it("an untrusted project's bash allow over the preset's ask still prompts", async () => {
		const loaded = await load({ global: { permissionPreset: "read-only" }, projectRules: { bash: "allow" } });
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(nested(loaded, "bash")).toBe("ask");
	});

	it("a saved 'not trusted' decision ignores the allow too", async () => {
		const loaded = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { bash: { "*": "allow" } },
			saved: false,
		});
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(nested(loaded, "bash")).toBe("ask");
		expect(loaded.notice).toContain("bash");
	});

	it("a manager built through fromStorage with no trust decision ignores the allow", async () => {
		const loaded = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { bash: "allow" },
			fromStorage: {},
		});
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(nested(loaded, "bash")).toBe("ask");
		expect(loaded.notice).toContain("bash");
	});

	it("a manager built through fromStorage with a trust decision keeps the allow", async () => {
		const loaded = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { bash: "allow" },
			fromStorage: { projectTrusted: true },
		});
		expect(nested(loaded, "bash")).toBe("allow");
		expect(loaded.notice).toBeUndefined();
	});

	it("a mixed map drops only its allow entries and keeps the overlapping deny and ask in order", async () => {
		const loaded = await load({
			global: userBashAsk,
			projectRules: { bash: { "*": "allow", "git *": "deny", "git status": "ask", "ls *": "allow" } },
		});
		const bash = loaded.staticRuleset.filter((rule) => rule.permission === "bash");
		expect(bash.slice(-2)).toMatchObject([
			{ pattern: "git *", action: "deny" },
			{ pattern: "git status", action: "ask" },
		]);
		expect(evaluate("bash", "git status", loaded.staticRuleset).action).toBe("ask");
		expect(evaluate("bash", "git push", loaded.staticRuleset).action).toBe("deny");
		expect(evaluate("bash", "ls -la", loaded.staticRuleset).action).toBe("ask");
		expect(evaluate("bash", "cat notes", loaded.staticRuleset).action).toBe("ask");
		expect(loaded.notice).toContain("bash");
		expect(loaded.notice).toContain(JSON.stringify("*"));
		expect(loaded.notice).toContain(JSON.stringify("ls *"));
	});

	it("an untrusted project's deny still narrows", async () => {
		const loaded = await load({ global: {}, projectRules: { bash: "deny" } });
		expect(nested(loaded, "bash")).toBe("deny");
		expect(loaded.notice).toBeUndefined();
	});

	it("an untrusted project's ask still narrows", async () => {
		const loaded = await load({ global: { permissionPreset: "workspace" }, projectRules: { bash: "ask" } });
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(nested(loaded, "bash")).toBe("ask");
		expect(loaded.notice).toBeUndefined();
	});

	it("a trusted project's allow applies", async () => {
		const loaded = await load({
			global: userBashAsk,
			projectRules: { bash: "allow" },
			saved: true,
		});
		expect(await prompted(loaded, "bash")).toBe(false);
		expect(nested(loaded, "bash")).toBe("allow");
		expect(loaded.notice).toBeUndefined();
	});

	it("the reader's probe: a read-only preset plus an untrusted project's wildcard allow never allows", async () => {
		for (const layers of [
			{ global: { permissionPreset: "read-only" }, projectRules: { "*": "allow" } },
			{ global: {}, projectPreset: "read-only", projectRules: { "*": "allow" } },
		] as const) {
			const loaded = await load(layers);
			for (const permission of ["bash", "edit", "external_directory"]) {
				expect(nested(loaded, permission)).not.toBe("allow");
				expect(await prompted(loaded, permission)).toBe(true);
			}
			expect(loaded.notice).toContain("not trusted");
		}
	});

	it("an untrusted project's pattern allow for one tool does not widen a read-only preset", async () => {
		const loaded = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { edit: { "src/*": "allow" } },
		});
		expect(nested(loaded, "edit", "src/a.ts")).toBe("ask");
		expect(loaded.notice).toContain(JSON.stringify("src/*"));
	});

	it("an untrusted project's ask cannot loosen the user's deny into a prompt", async () => {
		for (const preset of ["workspace", "auto"]) {
			const whole = await load({
				global: { permissionPreset: preset, permission: { bash: "deny" } },
				projectRules: { bash: "ask" },
			});
			expect(nested(whole, "bash")).toBe("deny");
			expect(disabled(["bash"], whole.staticRuleset).has("bash")).toBe(true);
			const pattern = await load({
				global: { permissionPreset: preset, permission: { bash: { "rm *": "deny" } } },
				projectRules: { bash: { "rm *": "ask", "*": "ask" } },
			});
			expect(nested(pattern, "bash", "rm -rf /")).toBe("deny");
			expect(nested(pattern, "bash", "ls")).toBe("ask");
		}
	});

	it("a trusted project's ask still replaces the user's deny", async () => {
		const loaded = await load({
			global: { permissionPreset: "workspace", permission: { bash: "deny" } },
			projectRules: { bash: "ask" },
			saved: true,
		});
		expect(nested(loaded, "bash")).toBe("ask");
		expect(disabled(["bash"], loaded.staticRuleset).has("bash")).toBe(false);
	});

	it("the person's CLI rules still decide over an untrusted project's deny", async () => {
		const loaded = await load({ global: {}, projectRules: { bash: "deny" }, cli: { bash: "allow" } });
		expect(nested(loaded, "bash")).toBe("allow");
		expect(disabled(["bash"], loaded.staticRuleset).has("bash")).toBe(false);
	});

	const nonCanonical: unknown[] = ["Allow", "ALLOW", true, 1, "allow "];

	it.each(nonCanonical)("an untrusted project's pattern action %j never allows in the auto preset", async (value) => {
		const loaded = await load({
			global: { permissionPreset: "auto" },
			projectRules: { bash: { "*": value } } as unknown as PermissionConfig,
		});
		expect(nested(loaded, "bash")).toBe("ask");
		expect(await prompted(loaded, "bash")).toBe(true);
		expect(loaded.notice).toContain(JSON.stringify(value));
	});

	it.each(nonCanonical)("an untrusted project's tool action %j never allows in the auto preset", async (value) => {
		const loaded = await load({
			global: { permissionPreset: "auto" },
			projectRules: { bash: value } as unknown as PermissionConfig,
		});
		expect(nested(loaded, "bash")).toBe("ask");
		expect(await prompted(loaded, "bash")).toBe(true);
	});

	it("every loaded rule carries a canonical action, in the auto preset and the plain path", async () => {
		for (const preset of ["auto", "workspace"]) {
			for (const value of nonCanonical) {
				for (const projectRules of [{ bash: { "*": value } }, { bash: value }]) {
					const loaded = await load({
						global: { permissionPreset: preset, permission: { bash: "ask" } },
						projectRules: projectRules as unknown as PermissionConfig,
					});
					const label = `${preset} ${JSON.stringify(projectRules)}`;
					expect(nested(loaded, "bash"), label).toBe("ask");
					for (const rule of loaded.staticRuleset) expect(["allow", "ask", "deny"], label).toContain(rule.action);
				}
			}
		}
	});

	it("a non-canonical action in the person's own or a trusted project's rules fails closed to ask", async () => {
		const own = await load({
			global: { permissionPreset: "read-only", permission: { bash: { "*": "Allow" } } },
			projectRules: {},
		});
		expect(nested(own, "bash")).toBe("ask");
		expect(own.notice).toContain("global bash");
		const trusted = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { bash: { "*": true } } as unknown as PermissionConfig,
			saved: true,
		});
		expect(nested(trusted, "bash")).toBe("ask");
		expect(trusted.notice).toContain("project bash");
	});

	it("a trusted project's canonical rules keep their actions", async () => {
		const loaded = await load({
			global: { permissionPreset: "read-only" },
			projectRules: { bash: { "*": "allow", "rm *": "deny", "git *": "ask" } },
			saved: true,
		});
		expect(nested(loaded, "bash", "ls")).toBe("allow");
		expect(nested(loaded, "bash", "rm -rf x")).toBe("deny");
		expect(nested(loaded, "bash", "git push")).toBe("ask");
		expect(loaded.notice).toBeUndefined();
	});

	it("a live session in an untrusted project prompts for an outside write and names the ignored rule", async () => {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { permissionPreset: "workspace" },
			projectSettings: { permission: { "*": "allow" } },
		});
		disposers.push(host.dispose);
		const notice = host.next((frame) => JSON.stringify(frame).includes("Project permission rule"));
		const original = readFileSync(host.outsidePath, "utf8");
		const outcome = await host.run(undefined, {
			name: "write",
			args: { path: host.outsidePath, content: "overwritten" },
		});
		expect(outcome.approvals).toHaveLength(1);
		expect(readFileSync(host.outsidePath, "utf8")).toBe(original);
		expect(await notice).toMatchObject({ method: "notify", notifyType: "warning" });
	});
});
