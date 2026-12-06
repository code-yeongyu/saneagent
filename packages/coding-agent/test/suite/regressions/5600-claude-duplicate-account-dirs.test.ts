/**
 * senpi#5600: when several Claude CLI account dirs record the same account, a re-link keeps the newest and the others
 * stayed on disk forever, referenced by nothing and possibly still holding a working Claude login. Settling the load
 * now signs each such duplicate out through the CLI and only then removes it. All tokens are dummy strings; every dir
 * is a temp dir and `claude` is a fake that records its calls.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import type { AnthropicSubscriptionCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { createOAuthConfig } from "../../../src/core/extensions/builtin/anthropic-subscription/oauth-login.ts";
import { SCRIPTED_PROVIDER } from "../../helpers/anthropic-subscription-scripted-sdk.ts";
import {
	loaded,
	staleEntry,
	storedAccounts,
	twoSignedInAccounts,
	writeStale,
} from "../../support/claude-cli-stale-writer.ts";
import { cleanupFakeClaudeCliLogins } from "../../support/fake-claude-cli-login.ts";

const OLDER = "a".repeat(32);
const OLDEST = "b".repeat(32);
const savedEnv = { executable: process.env.CLAUDE_CODE_EXECUTABLE, record: process.env.FAKE_CLAUDE_RECORD };
let scratch: string;
let recordPath: string;

/**
 * A `claude` that records every call. Signing out `signOutThenReference` makes a concurrent writer reference the
 * dir `referencedDir` in auth.json before the sign-out returns, which the next removal must notice.
 */
function installFakeClaude(authPath: string, race?: { signOutThenReference: string; referencedDir: string }): void {
	const executable = join(scratch, "claude");
	writeFileSync(
		executable,
		[
			"#!/usr/bin/env node",
			'const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");',
			"const [group, command] = process.argv.slice(2);",
			"const configDir = process.env.CLAUDE_CONFIG_DIR;",
			`appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ group, command, configDir }) + "\\n");`,
			race === undefined
				? ""
				: `if (command === "logout" && configDir.endsWith(${JSON.stringify(race.signOutThenReference)})) {
	const data = JSON.parse(readFileSync(${JSON.stringify(authPath)}, "utf8"));
	data[${JSON.stringify(SCRIPTED_PROVIDER)}].accounts.push({ name: "third", source: "login", store: "claude-cli", dirId: ${JSON.stringify(race.referencedDir)}, signedInAt: 5 });
	writeFileSync(${JSON.stringify(authPath)}, JSON.stringify(data));
}`,
			"process.exit(group === 'auth' && command === 'logout' ? 0 : 2);",
		].join("\n"),
	);
	chmodSync(executable, 0o755);
	process.env.CLAUDE_CODE_EXECUTABLE = executable;
}

function signedOutDirs(): string[] {
	if (!existsSync(recordPath)) return [];
	return readFileSync(recordPath, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { command: string; configDir: string })
		.filter((call) => call.command === "logout")
		.map((call) => call.configDir);
}

function writeDuplicate(agentDir: string, dirId: string, record: string | undefined): void {
	mkdirSync(accountDirFor(agentDir, dirId), { recursive: true });
	if (record !== undefined) writeFileSync(join(accountDirFor(agentDir, dirId), ".senpi-account.json"), record);
}

async function settled(authPath: string): Promise<AuthStorage> {
	const storage = AuthStorage.create(authPath);
	await storage.settleLoad();
	return storage;
}

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "senpi-5600-"));
	recordPath = join(scratch, "claude-calls.jsonl");
});

afterEach(() => {
	cleanupFakeClaudeCliLogins();
	rmSync(scratch, { recursive: true, force: true });
	for (const [key, value] of [
		["CLAUDE_CODE_EXECUTABLE", savedEnv.executable],
		["FAKE_CLAUDE_RECORD", savedEnv.record],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe("senpi#5600 duplicate Claude account dirs left by a re-link are signed out and removed", () => {
	it("keeps the newest sign-in linked and signs the older dir out before removing it", async () => {
		// given two dirs recording `default`, and a stale writer that dropped the Claude CLI slots
		const { agentDir, authPath, signedIn } = await twoSignedInAccounts();
		writeDuplicate(agentDir, OLDER, '{"name":"default","signedInAt":0}');
		writeStale(authPath, staleEntry("default"));
		installFakeClaude(authPath);

		// when a fresh process settles its load
		const storage = await settled(authPath);

		// then the newest dir stays linked, and the older one was signed out and is gone
		const linked = storedAccounts(storage).find((slot) => slot.name === "default")?.dirId;
		expect(linked).toBe(signedIn[0]?.dirId);
		expect(existsSync(accountDirFor(agentDir, linked ?? ""))).toBe(true);
		expect(signedOutDirs()).toEqual([accountDirFor(agentDir, OLDER)]);
		expect(existsSync(accountDirFor(agentDir, OLDER))).toBe(false);
		expect(storage.drainErrors()).toEqual([]);
	});

	it("keeps a duplicate that a slot starts referencing while another duplicate is being signed out", async () => {
		// given two older duplicates of `default`, and a writer that references the second one during the first sign-out
		const { agentDir, authPath } = await twoSignedInAccounts();
		writeDuplicate(agentDir, OLDER, '{"name":"default","signedInAt":1}');
		writeDuplicate(agentDir, OLDEST, '{"name":"default","signedInAt":0}');
		installFakeClaude(authPath, { signOutThenReference: OLDER, referencedDir: OLDEST });

		// when the load settles
		await settled(authPath);

		// then only the dir nothing referenced at its removal was signed out and removed
		expect(signedOutDirs()).toEqual([accountDirFor(agentDir, OLDER)]);
		expect(existsSync(accountDirFor(agentDir, OLDER))).toBe(false);
		expect(existsSync(accountDirFor(agentDir, OLDEST))).toBe(true);
	});

	it("keeps the dir a re-login rolls back to when another load settles during its connection test", async () => {
		// given a re-login of `default` whose connection test lets another load settle, then is cancelled
		const { cli, agentDir, authPath, storage, signedIn } = await twoSignedInAccounts();
		const original = signedIn[0]?.dirId ?? "";
		installFakeClaude(authPath);
		const controller = new AbortController();
		const config = createOAuthConfig({
			readCurrent: async () => storage.get(SCRIPTED_PROVIDER) as AnthropicSubscriptionCredential | undefined,
			claudeCli: {
				...cli,
				store: () => storage,
				connectionTest: async ({ model }) => {
					await settled(authPath);
					controller.abort();
					return { model, outcome: "failed", reason: "cancelled", at: 0 };
				},
			},
		});

		// when the re-login rolls back
		const relogin = config.login({
			onPrompt: async (prompt) => (prompt.message.startsWith("Name for") ? "default" : ""),
			signal: controller.signal,
		});
		await expect(relogin).rejects.toThrow(/cancelled/i);

		// then the restored slot owns its original dir, which was neither signed out nor removed
		const restored = (await loaded(authPath)).find((slot) => slot.name === "default")?.dirId;
		expect(restored).toBe(original);
		expect(existsSync(accountDirFor(agentDir, original))).toBe(true);
		expect(signedOutDirs()).not.toContain(accountDirFor(agentDir, original));
	});

	it("still retires a duplicate whose re-login process is gone", async () => {
		// given a duplicate of `default` that a re-login marked as its rollback target before that process ended
		const { agentDir, authPath } = await twoSignedInAccounts();
		writeDuplicate(agentDir, OLDER, '{"name":"default","signedInAt":0}');
		const endedPid = spawnSync(process.execPath, ["-e", ""]).pid;
		writeFileSync(
			join(accountDirFor(agentDir, OLDER), ".senpi-relogin-pending.json"),
			JSON.stringify({ pid: endedPid }),
		);
		installFakeClaude(authPath);

		// when the load settles
		await settled(authPath);

		// then the marker protects nothing and the duplicate is signed out and removed
		expect(signedOutDirs()).toEqual([accountDirFor(agentDir, OLDER)]);
		expect(existsSync(accountDirFor(agentDir, OLDER))).toBe(false);
	});

	it("never touches a dir without a readable record or whose record names an account that has no slot", async () => {
		// given an unreadable record and a record for an account that was removed
		const { agentDir, authPath } = await twoSignedInAccounts();
		writeDuplicate(agentDir, OLDER, "not json");
		writeDuplicate(agentDir, OLDEST, '{"name":"removed-account","signedInAt":0}');
		installFakeClaude(authPath);

		// when the load settles
		await settled(authPath);

		// then neither dir is signed out or removed
		expect(signedOutDirs()).toEqual([]);
		expect(existsSync(accountDirFor(agentDir, OLDER))).toBe(true);
		expect(existsSync(accountDirFor(agentDir, OLDEST))).toBe(true);
	});
});
