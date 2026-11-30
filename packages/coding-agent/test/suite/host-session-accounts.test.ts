import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as hostEnsure from "../../src/modes/rpc/host-ensure.ts";
import { listHostSessionAccounts } from "../../src/modes/rpc/host-session-accounts.ts";
import { runHostSessionRequest } from "../../src/modes/rpc/host-session-runner.ts";
import type { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { cleanupHostSessionRigs, rig, scratch } from "./host-session-support.ts";

afterEach(cleanupHostSessionRigs, 120_000);

const SECRET = "sk-host-accounts-secret-0123456789";

function storeApiKey(agentDir: string): void {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: SECRET } }), {
		mode: 0o600,
	});
}

// The accounts read must print only the allowlisted fields, whatever else the engine's rows carry.
describe("host session accounts and logout", () => {
	it("copies only provider, slotId, loginId and label from engine rows that carry credentials", async () => {
		const client = {
			getAuthProviders: async () => ({
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						authType: "oauth",
						status: { configured: true },
						loginId: "login-1",
						keyHint: "WXYZ",
						access: "access-token-SECRET",
					},
					{ id: "idle", name: "Idle", authType: "api_key", status: { configured: false }, key: "sk-SECRET" },
				],
			}),
			getProviderAccounts: async () => [
				{
					name: "slot-a",
					displayName: "Work",
					source: "login",
					blocked: false,
					pinned: false,
					email: "owner@example.com",
					refresh: "refresh-token-SECRET",
					token: "bearer-SECRET",
				},
			],
		} as unknown as Pick<RpcClient, "getAuthProviders" | "getProviderAccounts">;
		const accounts = await listHostSessionAccounts(client);
		expect(accounts).toEqual([{ provider: "openai", slotId: "slot-a", loginId: "login-1", label: "Work" }]);
		for (const row of accounts) expect(Object.keys(row).sort()).toEqual(["label", "loginId", "provider", "slotId"]);
		expect(JSON.stringify(accounts)).not.toMatch(/SECRET|WXYZ|owner@example\.com/);
	});

	it("lists a stored sign-in without its key, refuses a stale or linked logout, then signs out", async () => {
		const { target, ref, qa } = await rig(false, {}, storeApiKey);
		const listed = await runHostSessionRequest({ action: "accounts", target, ref });
		expect(listed).toMatchObject({ exitCode: 0, payload: { action: "accounts", sessionId: ref } });
		const openai = (listed.payload.accounts as { provider: string }[]).filter((row) => row.provider === "openai");
		expect(openai).toEqual([
			{ provider: "openai", slotId: expect.anything(), loginId: null, label: expect.any(String) },
		]);
		expect(JSON.stringify(listed.payload)).not.toContain(SECRET);

		const stale = await runHostSessionRequest({
			action: "logout",
			target,
			ref,
			provider: "openai",
			expectedLoginId: "not-the-stored-login",
		});
		expect(stale).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "stale_login" } });
		expect(readFileSync(join(qa.agentDir, "auth.json"), "utf8")).toContain(SECRET);

		const owner = join(scratch(), "owner-agent");
		mkdirSync(owner);
		writeFileSync(join(owner, "auth.json"), readFileSync(join(qa.agentDir, "auth.json")), { mode: 0o600 });
		rmSync(join(qa.agentDir, "auth.json"));
		symlinkSync(join(owner, "auth.json"), join(qa.agentDir, "auth.json"));
		const linked = await runHostSessionRequest({ action: "logout", target, ref, provider: "openai" });
		expect(linked).toMatchObject({ exitCode: 3, payload: { action: "refuse", reason: "linked_signin" } });
		expect(lstatSync(join(qa.agentDir, "auth.json")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(owner, "auth.json"), "utf8")).toContain(SECRET);

		rmSync(join(qa.agentDir, "auth.json"));
		storeApiKey(qa.agentDir);
		const signedOut = await runHostSessionRequest({ action: "logout", target, ref, provider: "openai" });
		expect(signedOut).toMatchObject({
			exitCode: 0,
			payload: { action: "logout", sessionId: ref, provider: "openai" },
		});
		expect(readFileSync(join(qa.agentDir, "auth.json"), "utf8")).not.toContain(SECRET);
		const after = await runHostSessionRequest({ action: "accounts", target, ref });
		expect(after.payload.accounts).not.toContainEqual(expect.objectContaining({ provider: "openai" }));
	}, 120_000);

	it.each([{ action: "accounts" as const }, { action: "logout" as const, provider: "openai" }])(
		"answers $action with host_unavailable and starts no host",
		async (verb) => {
			const ensure = vi.spyOn(hostEnsure, "ensureHost");
			const agentDir = scratch();
			const target = { agentDir, socket: join(agentDir, "absent.sock") };
			expect(await runHostSessionRequest({ ...verb, target, ref: "rpc-1" })).toMatchObject({
				exitCode: 3,
				payload: { action: "refuse", reason: "host_unavailable" },
			});
			expect(ensure).not.toHaveBeenCalled();
		},
	);
});
