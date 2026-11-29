import { describe, expect, it } from "vitest";
import {
	claudeCodeExecutableCandidates,
	type ExecutableDeps,
	resolveClaudeCodeExecutable,
} from "../src/core/extensions/builtin/anthropic-subscription/executable.ts";

function makeDeps(overrides: Partial<ExecutableDeps>): ExecutableDeps {
	return {
		platform: "darwin",
		arch: "arm64",
		env: () => undefined,
		resolve: () => {
			throw new Error("not found");
		},
		isFile: () => true,
		...overrides,
	};
}

describe("claudeCodeExecutableCandidates", () => {
	it.each([
		["the platform/arch package on darwin-arm64", "darwin", "arm64", undefined, ["darwin-arm64/claude"]],
		["the platform/arch package on darwin-x64", "darwin", "x64", undefined, ["darwin-x64/claude"]],
		[
			"glibc first, then musl on linux-x64 by default",
			"linux",
			"x64",
			undefined,
			["linux-x64/claude", "linux-x64-musl/claude"],
		],
		[
			"musl first, then glibc on a musl linux-arm64 host",
			"linux",
			"arm64",
			true,
			["linux-arm64-musl/claude", "linux-arm64/claude"],
		],
		["the .exe package on win32", "win32", "x64", undefined, ["win32-x64/claude.exe"]],
	] as const)("tries %s", (_label, platform, arch, musl, suffixes) => {
		expect(claudeCodeExecutableCandidates(platform, arch, musl)).toEqual(
			suffixes.map((suffix) => `@anthropic-ai/claude-agent-sdk-${suffix}`),
		);
	});
});

describe("resolveClaudeCodeExecutable", () => {
	it("honors CLAUDE_CODE_EXECUTABLE before anything else", () => {
		const deps = makeDeps({
			env: (name) => (name === "CLAUDE_CODE_EXECUTABLE" ? "/custom/claude" : undefined),
			isMusl: () => {
				throw new Error("must not detect libc when overridden");
			},
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/custom/claude");
	});

	it("prefers glibc on a glibc Linux host", () => {
		const seen: string[] = [];
		const deps = makeDeps({
			platform: "linux",
			arch: "x64",
			isMusl: () => false,
			resolve: (spec) => {
				seen.push(spec);
				return `/resolved/${spec}`;
			},
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/resolved/@anthropic-ai/claude-agent-sdk-linux-x64/claude");
		expect(seen).toEqual(["@anthropic-ai/claude-agent-sdk-linux-x64/claude"]);
	});

	it("prefers musl on a musl Linux host", () => {
		const deps = makeDeps({
			platform: "linux",
			arch: "arm64",
			isMusl: () => true,
			resolve: (spec) => `/resolved/${spec}`,
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe(
			"/resolved/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude",
		);
	});

	it("defaults to glibc when libc detection is inconclusive", () => {
		const deps = makeDeps({
			platform: "linux",
			arch: "x64",
			resolve: (spec) => `/resolved/${spec}`,
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/resolved/@anthropic-ai/claude-agent-sdk-linux-x64/claude");
	});

	it("falls back to musl when only that Linux package is installed", () => {
		const seen: string[] = [];
		const deps = makeDeps({
			platform: "linux",
			arch: "x64",
			isMusl: () => false,
			resolve: (spec) => {
				seen.push(spec);
				if (!spec.includes("musl")) throw new Error("not found");
				return `/resolved/${spec}`;
			},
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/resolved/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude");
		expect(seen).toEqual([
			"@anthropic-ai/claude-agent-sdk-linux-x64/claude",
			"@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
		]);
	});

	it("falls back to glibc when only that Linux package is installed", () => {
		const seen: string[] = [];
		const deps = makeDeps({
			platform: "linux",
			arch: "x64",
			isMusl: () => true,
			resolve: (spec) => {
				seen.push(spec);
				if (spec.includes("musl")) throw new Error("not found");
				return `/resolved/${spec}`;
			},
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/resolved/@anthropic-ai/claude-agent-sdk-linux-x64/claude");
		expect(seen).toEqual([
			"@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
			"@anthropic-ai/claude-agent-sdk-linux-x64/claude",
		]);
	});

	it("prefers the compiled-Bun extraction lane when running compiled", () => {
		const deps = makeDeps({
			isCompiledBun: () => true,
			extractFromBunfs: (embedded) => `/extracted${embedded}`,
			resolve: (spec) => `/embedded/${spec}`,
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe(
			"/extracted/embedded/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
		);
	});

	it("falls back to the node_modules probe when extraction throws", () => {
		const deps = makeDeps({
			isCompiledBun: () => true,
			extractFromBunfs: () => {
				throw new Error("not embedded");
			},
			resolve: (spec) => `/resolved/${spec}`,
		});
		expect(resolveClaudeCodeExecutable(deps)).toBe("/resolved/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude");
	});
});
