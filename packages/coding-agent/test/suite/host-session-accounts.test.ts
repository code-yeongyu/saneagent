import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as hostEnsure from "../../src/modes/rpc/host-ensure.ts";
import { listHostSessionAccounts } from "../../src/modes/rpc/host-session-accounts.ts";
import { runHostSessionRequest } from "../../src/modes/rpc/host-session-runner.ts";
import type { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { cleanupHostSessionRigs, rig, scratch } from "./host-session-support.ts";

afterEach(cleanupHostSessionRigs, 120_000);

const OPENAI_KEY = "sk-host-accounts-openai-0123456789";
const GROQ_KEY = "sk-host-accounts-groq-0123456789";
const STORED = JSON.stringify({
	openai: { type: "api_key", key: OPENAI_KEY },
	groq: { type: "api_key", key: GROQ_KEY },
});

function storeKeys(agentDir: string): void {
	writeFileSync(join(agentDir, "auth.json"), STORED, { mode: 0o600 });
}

const DEFAULT_ACCOUNT = { name: "default", source: "login", blocked: false, pinned: false };

// The accounts read must print only the allowlisted fields, whatever else the engine's rows carry.
describe("host session accounts, logout and remove-account", () => {
	it("copies only the allowlisted account fields from engine rows that carry credentials", async () => {
		const client = {
			getAuthProviders: async () => ({
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						status: { configured: true },
						loginId: "login-1",
						keyHint: "WXYZ",
						access: "access-SECRET",
					},
					{ id: "idle", name: "Idle", status: { configured: false }, key: "sk-SECRET" },
				],
			}),
			getProviderAccounts: async () => [
				{
					name: "slot-a",
					displayName: "Work",
					source: "login",
					blocked: true,
					blockedReason: "rate_limit",
					blockedUntil: 1_800_000_000_000,
					pinned: true,
					email: "owner@example.com",
					check: { model: "m", outcome: "failed", message: "token SECRET rejected", at: 1 },
					refresh: "refresh-SECRET",
					token: "bearer-SECRET",
				},
			],
		} as unknown as Pick<RpcClient, "getAuthProviders" | "getProviderAccounts">;
		const providers = await listHostSessionAccounts(client);
		expect(providers).toEqual([
			{
				provider: "openai",
				accounts: [
					{
						name: "slot-a",
						displayName: "Work",
						source: "login",
						blocked: true,
						blockedReason: "rate_limit",
						blockedUntil: 1_800_000_000_000,
						pinned: true,
					},
				],
			},
		]);
		expect(Object.keys(providers[0] ?? {}).sort()).toEqual(["accounts", "provider"]);
		expect(JSON.stringify(providers)).not.toMatch(/SECRET|WXYZ|login-1|owner@example\.com/);
	});

	it("lists stored sign-ins without their keys, refuses with codes, then removes and signs out", async () => {
		const { target, ref, qa } = await rig(false, {}, storeKeys);
		const listed = await runHostSessionRequest({ action: "accounts", target, ref });
		expect(listed).toMatchObject({ exitCode: 0, payload: { action: "accounts", sessionId: ref } });
		expect(listed.payload.providers).toEqual(
			expect.arrayContaining([
				{ provider: "openai", accounts: [DEFAULT_ACCOUNT] },
				{ provider: "groq", accounts: [DEFAULT_ACCOUNT] },
			]),
		);
		expect(JSON.stringify(listed.payload)).not.toMatch(new RegExp(`${OPENAI_KEY}|${GROQ_KEY}`));

		const missing = await runHostSessionRequest({
			action: "remove-account",
			target,
			ref,
			provider: "groq",
			name: "nope",
		});
		expect(missing).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "account_not_found" } });
		const stale = await runHostSessionRequest({
			action: "logout",
			target,
			ref,
			provider: "openai",
			expectedLoginId: "not-the-stored-login",
		});
		expect(stale).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "stale_login" } });

		const owner = join(scratch(), "owner-agent");
		mkdirSync(owner);
		writeFileSync(join(owner, "auth.json"), STORED, { mode: 0o600 });
		rmSync(join(qa.agentDir, "auth.json"));
		symlinkSync(join(owner, "auth.json"), join(qa.agentDir, "auth.json"));
		const linkedLogout = await runHostSessionRequest({ action: "logout", target, ref, provider: "openai" });
		expect(linkedLogout).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "linked_signin" } });
		const linkedRemove = await runHostSessionRequest({
			action: "remove-account",
			target,
			ref,
			provider: "groq",
			name: "default",
		});
		expect(linkedRemove).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "linked_signin" } });
		expect(String(linkedRemove.payload.detail)).not.toContain(qa.agentDir);
		expect(lstatSync(join(qa.agentDir, "auth.json")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(owner, "auth.json"), "utf8")).toBe(STORED);

		rmSync(join(qa.agentDir, "auth.json"));
		storeKeys(qa.agentDir);
		const removed = await runHostSessionRequest({
			action: "remove-account",
			target,
			ref,
			provider: "groq",
			name: "default",
		});
		expect(removed).toMatchObject({
			exitCode: 0,
			payload: { action: "remove-account", sessionId: ref, provider: "groq", name: "default" },
		});
		const signedOut = await runHostSessionRequest({ action: "logout", target, ref, provider: "openai" });
		expect(signedOut).toMatchObject({
			exitCode: 0,
			payload: { action: "logout", sessionId: ref, provider: "openai" },
		});
		const stored = readFileSync(join(qa.agentDir, "auth.json"), "utf8");
		expect(stored).not.toContain(GROQ_KEY);
		expect(stored).not.toContain(OPENAI_KEY);
		const after = (await runHostSessionRequest({ action: "accounts", target, ref })).payload.providers;
		expect(after).not.toContainEqual(expect.objectContaining({ provider: "openai" }));
		expect(after).not.toContainEqual(expect.objectContaining({ provider: "groq" }));
	});

	it("names the account that takes over after removing the pinned one, then none after the last", async () => {
		const pool = {
			openai: {
				type: "api_key",
				key: "sk-pool-a",
				accounts: [
					{ name: "a", key: "sk-pool-a", source: "login" },
					{ name: "b", key: "sk-pool-b", source: "login" },
					{ name: "c", key: "sk-pool-c", source: "login" },
				],
				pinned: "a",
				order: ["c", "b"],
			},
		};
		const { target, ref } = await rig(false, {}, (dir) =>
			writeFileSync(join(dir, "auth.json"), JSON.stringify(pool), { mode: 0o600 }),
		);
		const remove = (name: string) =>
			runHostSessionRequest({ action: "remove-account", target, ref, provider: "openai", name });
		expect(await remove("a")).toMatchObject({ exitCode: 0, payload: { name: "a", next: { name: "c" } } });
		expect(await remove("c")).toMatchObject({ exitCode: 0, payload: { name: "c", next: { name: "b" } } });
		expect(await remove("b")).toMatchObject({ exitCode: 0, payload: { name: "b", next: null } });
	});

	it.each([
		{ action: "accounts" as const },
		{ action: "logout" as const, provider: "openai" },
		{ action: "remove-account" as const, provider: "openai", name: "default" },
	])("answers $action with host_unavailable and starts no host", async (verb) => {
		const ensure = vi.spyOn(hostEnsure, "ensureHost");
		const agentDir = scratch();
		const target = { agentDir, socket: join(agentDir, "absent.sock") };
		expect(await runHostSessionRequest({ ...verb, target, ref: "rpc-1" })).toMatchObject({
			exitCode: 3,
			payload: { action: "refuse", reason: "host_unavailable" },
		});
		expect(ensure).not.toHaveBeenCalled();
	});
});
