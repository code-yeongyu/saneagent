import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.mocked(spawn);

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn() };
});

import {
	describeClaudeLane,
	probeAmbientClaudeAuthStatus,
} from "../src/core/extensions/builtin/anthropic-subscription/availability.ts";
import {
	overrideExecutableDeps,
	resetExecutableDeps,
} from "../src/core/extensions/builtin/anthropic-subscription/executable.ts";

const executable = "/fixture/claude";

function fakeChild(outcome: 0 | 1 | "error"): ChildProcess {
	const child = new EventEmitter() as unknown as ChildProcess;
	queueMicrotask(() => {
		if (outcome === "error") {
			child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
			return;
		}
		child.emit("close", outcome);
	});
	return child;
}

beforeEach(() => {
	spawnMock.mockReset();
	overrideExecutableDeps({
		platform: "darwin",
		arch: "arm64",
		env: (name) => (name === "CLAUDE_CODE_EXECUTABLE" ? executable : undefined),
		isFile: (path) => path === executable,
	});
});

afterEach(() => {
	resetExecutableDeps();
	vi.unstubAllEnvs();
});

describe("readAmbientClaudeAuthStatus", () => {
	it("hides the Claude auth status probe window", async () => {
		spawnMock.mockReturnValue(fakeChild(0));

		await expect(probeAmbientClaudeAuthStatus()).resolves.toBe(true);
		expect(spawnMock).toHaveBeenCalledWith(executable, ["auth", "status"], {
			env: expect.any(Object),
			stdio: "ignore",
			windowsHide: true,
		});
	});

	// senpi#1195: a host key would make the probe report the key as a login, and the turn lane drops it.
	it("probes with the ambient lane's environment, without the host API and gateway auth", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "dummy-api-key");
		vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "dummy-auth-token");
		vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.invalid");
		vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "x-gateway-key: dummy-header");
		vi.stubEnv("SENPI_SEED", "dummy-seed");
		vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
		spawnMock.mockReturnValue(fakeChild(0));

		await probeAmbientClaudeAuthStatus();

		const env = spawnMock.mock.calls[0]?.[2]?.env ?? {};
		for (const name of [
			"ANTHROPIC_API_KEY",
			"ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_BASE_URL",
			"ANTHROPIC_CUSTOM_HEADERS",
			"SENPI_SEED",
		]) {
			expect(env).not.toHaveProperty(name);
		}
		expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
		expect(env.PATH).toBe(process.env.PATH);
	});

	// readAmbientClaudeAuthStatus memoises its result for 30s, so the outcome cases probe directly:
	// through the reader they would all observe the first `true` this file already cached.
	it("returns false for a non-zero exit", async () => {
		spawnMock.mockReturnValue(fakeChild(1));
		await expect(probeAmbientClaudeAuthStatus()).resolves.toBe(false);
	});

	// senpi#5132: in Claude Code's bare mode the probe never reads the OAuth login and reports the provider unconfigured.
	it("spawns the probe without the host's bare mode and keeps the rest of the environment", async () => {
		vi.stubEnv("CLAUDE_CODE_SIMPLE", "1");
		vi.stubEnv("KEEP_ME", "kept");
		spawnMock.mockReturnValue(fakeChild(0));

		await expect(probeAmbientClaudeAuthStatus()).resolves.toBe(true);
		const environment = spawnMock.mock.calls[0]?.[2]?.env;
		expect(environment).toMatchObject({ KEEP_ME: "kept" });
		expect(environment).not.toHaveProperty("CLAUDE_CODE_SIMPLE");
	});

	it("returns false when the probe cannot spawn", async () => {
		spawnMock.mockReturnValue(fakeChild("error"));
		await expect(probeAmbientClaudeAuthStatus()).resolves.toBe(false);
	});

	// #1541: the probe shares the validating resolver, so a path this process cannot stat is never spawned.
	it("returns false without spawning when no candidate is a file", async () => {
		overrideExecutableDeps({ isFile: () => false });
		await expect(probeAmbientClaudeAuthStatus()).resolves.toBe(false);
		expect(spawnMock).not.toHaveBeenCalled();
	});
});

describe("describeClaudeLane", () => {
	it("reports the same validated executable the query path uses and the host runtime", () => {
		expect(describeClaudeLane()).toEqual({
			runtime: process.versions.bun === undefined ? "node" : "bun",
			executable,
			source: "override",
			tried: [executable],
		});
	});

	it("reports every candidate tried when nothing is spawnable", () => {
		overrideExecutableDeps({ isFile: () => false, resolve: (spec) => `/resolved/${spec}` });
		const lane = describeClaudeLane();
		expect(lane.executable).toBeUndefined();
		expect(lane.tried).toEqual([
			executable,
			"/resolved/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
			"claude on PATH (PATH is unset)",
		]);
	});
});
