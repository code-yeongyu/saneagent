/**
 * The provider lanes cache their settings manager across calls. The trust the caller passes is part of the cache key:
 * a manager built for a trusted read must never answer an untrusted one in the same folder (N4).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { loadAnthropicSubscriptionProviderSettingsFromDisk } from "../../../src/core/extensions/builtin/anthropic-subscription/settings.ts";
import { loadCursorCliOauthProviderSettingsFromDisk } from "../../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";

let scratch: string;
let project: string;

beforeEach(() => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "trust-provider-cache-")));
	const agentDir = join(scratch, "agent");
	project = join(scratch, "home", "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(
		join(project, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({
			anthropicSubscriptionProvider: { enabled: false },
			cursorCliOauthProvider: { enabled: false },
		}),
	);
	vi.stubEnv("HOME", join(scratch, "home"));
	vi.stubEnv("SENPI_CODING_AGENT_DIR", agentDir);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

describe("N4: the provider settings cache is keyed by the caller's trust", () => {
	it("Anthropic subscription: an untrusted read after a trusted one does not see the project file", () => {
		expect(loadAnthropicSubscriptionProviderSettingsFromDisk(project, true).enabled).toBe(false);
		expect(loadAnthropicSubscriptionProviderSettingsFromDisk(project, false).enabled).not.toBe(false);
	});

	it("Cursor CLI: an untrusted read after a trusted one does not see the project file", () => {
		expect(loadCursorCliOauthProviderSettingsFromDisk(project, true).explicitlyDisabled).toBe(true);
		expect(loadCursorCliOauthProviderSettingsFromDisk(project, false).explicitlyDisabled).toBe(false);
	});
});
