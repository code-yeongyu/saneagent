import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	claudeCliKeychainService,
	type KeychainReaderDeps,
	readClaudeCliKeychainToken,
} from "../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";

// senpi#7837: on macOS the claude CLI keeps a config dir's login in the Keychain, so a linked agent reads the owner
// account's token there, read only. Security contract: never refreshed or written, and never read off macOS.
// Each failure is told truly: a missing item, an unreadable one (a refusal or a prompt nobody answered: never
// "expired"), and a token that was read and found past its expiry.
const dir = "/Users/owner/.omo/agent/anthropic-subscription-claude/0123456789abcdef0123456789abcdef";
const now = 1_000_000;
const clock = () => now;
const item = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: "owner-token", expiresAt } });
const service = `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;

/** `answers[i]` answers the i-th `security` call: the existence check, then the secret read. */
function fake(platform: NodeJS.Platform, answers: readonly (string | Error)[], user = "owner") {
	const calls: (readonly string[])[] = [];
	const deps: KeychainReaderDeps = {
		platform,
		user: () => user,
		run: async (args) => {
			const answer = answers[calls.length] ?? new Error("unexpected call");
			calls.push(args);
			if (answer instanceof Error) throw answer;
			return `${answer}\n`;
		},
	};
	return { deps, calls };
}
const exists = 'keychain: "/Users/owner/Library/Keychains/login.keychain-db"';
const securityError = (code: number, stderr: string) =>
	Object.assign(new Error(`security exited ${code}`), { code, stderr });

describe("claude CLI Keychain token (#7837)", () => {
	it("checks the item without its secret, then reads it, named the way Claude Code names it", async () => {
		const { deps, calls } = fake("darwin", [exists, item(now + 60_000)]);
		expect(await readClaudeCliKeychainToken(dir, clock, deps)).toEqual({ kind: "token", accessToken: "owner-token" });
		expect(claudeCliKeychainService(dir)).toBe(service);
		expect(calls).toEqual([
			["find-generic-password", "-a", "owner", "-s", service],
			["find-generic-password", "-a", "owner", "-s", service, "-w"],
		]);
	});

	it("accepts a hex-encoded item", async () => {
		const { deps } = fake("darwin", [exists, Buffer.from(item(now + 60_000)).toString("hex")]);
		expect(await readClaudeCliKeychainToken(dir, clock, deps)).toEqual({ kind: "token", accessToken: "owner-token" });
	});

	it("tells a missing item apart without asking for the secret", async () => {
		const { deps, calls } = fake("darwin", [
			securityError(44, "The specified item could not be found in the keychain."),
		]);
		expect(await readClaudeCliKeychainToken(dir, clock, deps)).toEqual({ kind: "missing" });
		expect(calls).toHaveLength(1);
	});

	it("reports an item it may not read as unreadable, never as expired", async () => {
		// A prompt nobody answers ends at the runner's timeout; a refusal or a locked Keychain exits non-zero.
		for (const failure of [
			Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }),
			securityError(36, "User interaction is not allowed."),
			securityError(128, "User canceled the operation."),
		]) {
			expect(await readClaudeCliKeychainToken(dir, clock, fake("darwin", [exists, failure]).deps)).toEqual({
				kind: "unreadable",
			});
		}
		expect(await readClaudeCliKeychainToken(dir, clock, fake("darwin", [exists, "not json"]).deps)).toEqual({
			kind: "unreadable",
		});
	});

	it("does not pass an access token that expired while the Keychain read was in progress", async () => {
		const { deps, calls } = fake("darwin", [exists, item(now + 1)]);
		expect(await readClaudeCliKeychainToken(dir, () => now + calls.length, deps)).toEqual({
			kind: "stale",
		});
	});

	it("uses Claude Code's fallback account for a user name it would not accept", async () => {
		const { deps, calls } = fake("darwin", [exists, item(now + 60_000)], "o wner");
		await readClaudeCliKeychainToken(dir, clock, deps);
		expect(calls[0]?.[2]).toBe("claude-code-user");
	});

	it("never runs off macOS", async () => {
		const { deps, calls } = fake("linux", [exists, item(now + 60_000)]);
		expect(await readClaudeCliKeychainToken(dir, clock, deps)).toBeUndefined();
		expect(calls).toEqual([]);
	});
});
