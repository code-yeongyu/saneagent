/**
 * A reader that runs for a session acts on THAT session's decided trust, looked up by its id, and only while the
 * session lives. Each row pins one guard: the registry lookup itself, the session id the provider extensions record
 * at session_start, and the unregister on dispose. The saved decision always says the opposite of the session, so a
 * reader that falls back to it answers the wrong way.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { registerAnthropicSubscriptionExtension } from "../../../src/core/extensions/builtin/anthropic-subscription/index.ts";
import { registerCursorCliOauthExtension } from "../../../src/core/extensions/builtin/cursor-cli-oauth/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import type { ProviderConfigInput } from "../../../src/core/provider-composer.ts";
import { projectTrustFor, registerSessionProjectTrust } from "../../../src/core/session-project-trust.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

let scratch: string;
let agentDir: string;
let project: string;
let serial = 0;
const harnesses: Harness[] = [];

beforeEach(() => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "trust-session-lookup-")));
	agentDir = join(scratch, "agent");
	project = join(scratch, "home", "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
	vi.stubEnv("HOME", join(scratch, "home"));
	vi.stubEnv("SENPI_CODING_AGENT_DIR", agentDir);
});

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

const nextSessionId = (): string => `trust-session-lookup-${process.pid}-${++serial}`;

function register(install: (pi: ExtensionAPI) => void): {
	provider: ProviderConfigInput;
	start: (sessionId: string) => void;
} {
	let provider: ProviderConfigInput | undefined;
	const starts: Array<(event: unknown, ctx: unknown) => void> = [];
	const pi = {
		cwd: project,
		registerProvider: (_name: string, config: ProviderConfigInput) => {
			provider = config;
		},
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
			if (event === "session_start") starts.push(handler);
		},
	} as unknown as ExtensionAPI;
	install(pi);
	if (provider === undefined) throw new Error("the extension registered no provider");
	const registered = provider;
	return {
		provider: registered,
		start: (sessionId) => {
			for (const handler of starts)
				handler({ type: "session_start" }, { sessionManager: { getSessionId: () => sessionId } });
		},
	};
}

describe("N1: the session-id trust lookup", () => {
	it("the registry answers with the session's decision, not the saved one", async () => {
		await new ProjectTrustStore(agentDir).set(project, true);
		const sessionId = nextSessionId();
		const unregister = registerSessionProjectTrust(sessionId, () => false);
		try {
			expect(projectTrustFor({ sessionId, cwd: project, agentDir })).toBe(false);
			expect(projectTrustFor({ cwd: project, agentDir })).toBe(true);
		} finally {
			unregister();
		}
	});

	it("the cursor lane reads the project's kill switch under the bound session's trust", () => {
		// Global: plan mode (eligible). Project: the verbatim kill switch, read only under trust.
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ cursorCliOauthProvider: { executionMode: "plan" } }),
		);
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ cursorCliOauthProvider: { enabled: false } }),
		);
		const lane = register((pi) =>
			registerCursorCliOauthExtension(pi, {
				cwd: project,
				agentDir,
				store: new InMemoryCredentialStore(),
				resolveExecutable: () => "/usr/bin/false",
			}),
		);
		expect(lane.provider.fallbackEligible?.()).toBe(true);
		const sessionId = nextSessionId();
		const unregister = registerSessionProjectTrust(sessionId, () => true);
		try {
			lane.start(sessionId);
			expect(lane.provider.fallbackEligible?.()).toBe(false);
		} finally {
			unregister();
		}
	});

	it("the Anthropic subscription lane reads the project's kill switch under the bound session's trust", () => {
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ anthropicSubscriptionProvider: { enabled: false } }),
		);
		const lane = register((pi) => registerAnthropicSubscriptionExtension(pi));
		expect(lane.provider.fallbackEligible?.()).toBe(true);
		const sessionId = nextSessionId();
		const unregister = registerSessionProjectTrust(sessionId, () => true);
		try {
			lane.start(sessionId);
			expect(lane.provider.fallbackEligible?.()).toBe(false);
		} finally {
			unregister();
		}
	});
});

describe("N2: a disposed session's trust is withdrawn from the registry", () => {
	it("after dispose, readers fall back to the saved decision", async () => {
		const harness = await createHarness({ projectTrusted: true, cwd: project });
		harnesses.push(harness);
		const sessionId = harness.sessionManager.getSessionId();
		const sessionAgentDir = harness.session.agentDir;
		expect(projectTrustFor({ sessionId, cwd: project, agentDir: sessionAgentDir })).toBe(true);
		harness.session.dispose();
		expect(projectTrustFor({ sessionId, cwd: project, agentDir: sessionAgentDir })).toBe(false);
	});
});
