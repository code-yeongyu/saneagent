import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	claudeCliKeychainService,
	KEYCHAIN_UNREADABLE,
	type KeychainReaderDeps,
	readClaudeCliKeychainToken,
} from "../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";

// senpi#7837: on macOS the claude CLI keeps a config dir's login in the Keychain, so a linked agent reads the owner
// account's token there, read only. Security contract: never refreshed or written, and never read off macOS.
const dir = "/Users/owner/.omo/agent/anthropic-subscription-claude/0123456789abcdef0123456789abcdef";
const now = 1_000_000;
const item = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: "owner-token", expiresAt } });

function fake(platform: NodeJS.Platform, answer: string | Error, user = "owner") {
	const calls: (readonly string[])[] = [];
	const deps: KeychainReaderDeps = {
		platform,
		user: () => user,
		run: async (args) => {
			calls.push(args);
			if (answer instanceof Error) throw answer;
			return `${answer}\n`;
		},
	};
	return { deps, calls };
}

describe("claude CLI Keychain token (#7837)", () => {
	it("reads the config dir's own item, named the way Claude Code names it", async () => {
		const { deps, calls } = fake("darwin", item(now + 60_000));
		expect(await readClaudeCliKeychainToken(dir, now, deps)).toBe("owner-token");
		const service = `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
		expect(claudeCliKeychainService(dir)).toBe(service);
		expect(calls).toEqual([["find-generic-password", "-a", "owner", "-s", service, "-w"]]);
	});

	it("accepts a hex-encoded item", async () => {
		const { deps } = fake("darwin", Buffer.from(item(now + 60_000)).toString("hex"));
		expect(await readClaudeCliKeychainToken(dir, now, deps)).toBe("owner-token");
	});

	it("refuses an expired token, a missing or locked item, and a malformed one", async () => {
		expect(await readClaudeCliKeychainToken(dir, now, fake("darwin", item(now)).deps)).toBeUndefined();
		expect(
			await readClaudeCliKeychainToken(dir, now, fake("darwin", new Error("item not found")).deps),
		).toBeUndefined();
		expect(await readClaudeCliKeychainToken(dir, now, fake("darwin", "not json").deps)).toBeUndefined();
	});

	it("tells a Keychain macOS refuses this process apart from a missing login", async () => {
		// Box A: an engine started from an ssh shell gets errSecInteractionNotAllowed (exit 36), not "item not found".
		const refused = Object.assign(new Error("security exited 36"), {
			code: 36,
			stderr: "User interaction is not allowed.",
		});
		expect(await readClaudeCliKeychainToken(dir, now, fake("darwin", refused).deps)).toBe(KEYCHAIN_UNREADABLE);
		const missing = Object.assign(new Error("security exited 44"), {
			code: 44,
			stderr: "The specified item could not be found.",
		});
		expect(await readClaudeCliKeychainToken(dir, now, fake("darwin", missing).deps)).toBeUndefined();
	});

	it("uses Claude Code's fallback account for a user name it would not accept", async () => {
		const { deps, calls } = fake("darwin", item(now + 60_000), "o wner");
		await readClaudeCliKeychainToken(dir, now, deps);
		expect(calls[0]?.[2]).toBe("claude-code-user");
	});

	it("never runs off macOS", async () => {
		const { deps, calls } = fake("linux", item(now + 60_000));
		expect(await readClaudeCliKeychainToken(dir, now, deps)).toBeUndefined();
		expect(calls).toEqual([]);
	});
});
