import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { loadSubscriptionSettings } from "../../src/core/extensions/builtin/antigravity-acp/subscription-settings.ts";
import { registerSubscriptionTools } from "../../src/core/extensions/builtin/antigravity-acp/subscription-tools.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function directory(): string {
	const root = mkdtempSync(join(tmpdir(), "agy-delegation-test-"));
	roots.push(root);
	return root;
}

describe("subscription delegation opt-in", () => {
	test("ignores project opt-in and the API provider login", () => {
		const root = directory();
		mkdirSync(join(root, ".senpi"));
		writeFileSync(
			join(root, ".senpi", "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: { enabled: true, subscription: { enabled: true } },
			}),
		);
		writeFileSync(join(root, "settings.json"), JSON.stringify({ antigravityAcpProvider: { enabled: true } }));
		expect(loadSubscriptionSettings(root, {})).toEqual({});
	});

	test.each([
		["true", true],
		["TRUE", true],
		["True", true],
		["1", true],
		["false", false],
		["0", false],
		["garbage", false],
	] as const)("environment opt-in fails closed for %s", (value, expected) => {
		const root = directory();
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({
				antigravityAcpProvider: { subscription: { enabled: true } },
			}),
		);
		expect(loadSubscriptionSettings(root, { SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED: value }).enabled).toBe(
			expected,
		);
	});

	test.each([false, true])("registers delegation tools only for explicit subscription opt-in %s", (enabled) => {
		const root = directory();
		vi.stubEnv("SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED", enabled ? "true" : "false");
		const names: string[] = [];
		const host: Pick<ExtensionAPI, "registerTool"> = {
			registerTool(tool) {
				names.push(tool.name);
			},
		};
		registerSubscriptionTools(host, root);
		expect(names).toEqual(enabled ? ["antigravity_acp_models", "antigravity_acp_task"] : []);
	});
});
