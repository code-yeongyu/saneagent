/**
 * A sign-in store linked from another account's agent dir (the dori.bot desktop links the owner's `auth.json` into a
 * Dori's agent dir) belongs to its owner: this engine never writes it, never runs a token exchange for it, never signs
 * it out, and serves a Claude CLI account from the owner's current token without touching the owner's files.
 * Security contract: the owner's files keep their bytes and inode, and the Dori's link stays a link.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelsError, type OAuthAuth } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import type { SDKMessage, SdkQuery } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { LinkedSignInError } from "../../../src/core/linked-sign-in.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { cliLaneEnv, cliSlot } from "../../support/claude-cli-test-slots.ts";

const roots: string[] = [];
afterEach(() => {
	resetAuthLaneBoundary();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fingerprint = (path: string) => ({
	sha: createHash("sha256").update(readFileSync(path)).digest("hex"),
	ino: statSync(path).ino,
});

/** The owner's agent dir holding `stored`, and a Dori agent dir whose `auth.json` links to it. */
function linkedStore(stored: object) {
	const root = mkdtempSync(join(tmpdir(), "linked-signin-"));
	roots.push(root);
	const owner = join(root, "owner-agent");
	const dori = join(root, "dori-agent");
	mkdirSync(owner, { mode: 0o700 });
	mkdirSync(dori, { mode: 0o700 });
	writeFileSync(join(owner, "auth.json"), JSON.stringify(stored), { mode: 0o600 });
	symlinkSync(join(owner, "auth.json"), join(dori, "auth.json"));
	const before = fingerprint(join(owner, "auth.json"));
	const ownerUntouched = () => {
		expect(fingerprint(join(owner, "auth.json"))).toEqual(before);
		expect(lstatSync(join(dori, "auth.json")).isSymbolicLink()).toBe(true);
	};
	return { owner, dori, ownerUntouched };
}

describe("a sign-in store linked from another account's agent dir", () => {
	it("refuses every write, leaving the owner's file and the link as they were", async () => {
		const { dori, ownerUntouched } = linkedStore({ openai: { type: "api_key", key: "sk-owner" } });
		const storage = AuthStorage.create(join(dori, "auth.json"));

		await expect(storage.modify("openai", async () => ({ type: "api_key", key: "sk-dori" }))).rejects.toBeInstanceOf(
			LinkedSignInError,
		);
		expect((await storage.read("openai"))?.type).toBe("api_key");
		ownerUntouched();
	});

	it("refuses a synchronous credential write (an API-key login), leaving the owner's file and the link", () => {
		const { dori, ownerUntouched } = linkedStore({ openai: { type: "api_key", key: "sk-owner" } });
		const storage = AuthStorage.create(join(dori, "auth.json"));

		expect(() => storage.set("anthropic", { type: "api_key", key: "sk-dori" })).toThrow(LinkedSignInError);
		ownerUntouched();
	});

	it("never runs a token exchange for an expired OAuth credential", async () => {
		const expired = { type: "oauth", access: "a-owner", refresh: "r-owner", expires: Date.now() - 60_000 };
		const { dori, ownerUntouched } = linkedStore({ "kimi-coding": expired });
		const storage = AuthStorage.create(join(dori, "auth.json"));
		const refresh = vi.fn(async () => ({
			...expired,
			access: "a-new",
			refresh: "r-new",
			expires: Date.now() + 3_600_000,
		}));
		const oauth = { name: "fake", refresh, toAuth: async () => ({ apiKey: "x" }) } as unknown as OAuthAuth;

		const failure = await storage.refreshOAuthCredential("kimi-coding", oauth).catch((error: unknown) => error);
		expect((failure as Error).cause).toBeInstanceOf(LinkedSignInError);
		expect(refresh).not.toHaveBeenCalled();
		ownerUntouched();
	});

	it("refuses a sign-out with linked_signin before anything is signed out", async () => {
		const { dori, ownerUntouched } = linkedStore({ openai: { type: "api_key", key: "sk-owner" } });
		const storage = AuthStorage.create(join(dori, "auth.json"));
		const runtime = await ModelRuntime.create({ credentials: storage, modelsPath: null, allowModelNetwork: false });

		const refused = await runtime.logoutProvider("openai").catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ModelsError);
		expect((refused as ModelsError).code).toBe("linked_signin");
		ownerUntouched();
	});

	it("serves a Claude CLI account from the owner's current token, with the Dori's own config dir", async () => {
		const slot = cliSlot("owner");
		const { owner, dori, ownerUntouched } = linkedStore({
			"anthropic-subscription": addAccount(emptyCredential(), slot),
		});
		const ownerSeat = accountDirFor(owner, slot.dirId);
		mkdirSync(ownerSeat, { recursive: true, mode: 0o700 });
		const credentials = { claudeAiOauth: { accessToken: "owner-access", expiresAt: Date.now() + 3_600_000 } };
		writeFileSync(join(ownerSeat, ".credentials.json"), JSON.stringify(credentials), { mode: 0o600 });
		const seatBefore = fingerprint(join(ownerSeat, ".credentials.json"));
		overrideAuthLaneBoundary({
			createStore: () => AuthStorage.create(join(dori, "auth.json")),
			env: () => cliLaneEnv(),
			getAgentDir: () => dori,
			platform: () => "linux",
		});
		const seen: Record<string, string | undefined>[] = [];
		const query: SdkQuery = (input) => {
			seen.push({ ...(input.options?.env ?? {}) });
			return {
				async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
					yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
				},
				async interrupt() {},
				close() {},
			};
		};

		for await (const _ of queryWithAuthLane({ prompt: "", query, buildOptions: () => ({}), providerSettings: {} })) {
			// drain
		}

		expect(seen[0]?.CLAUDE_CODE_OAUTH_TOKEN).toBe("owner-access");
		expect(seen[0]?.CLAUDE_CONFIG_DIR).toBe(accountDirFor(dori, slot.dirId));
		expect(fingerprint(join(ownerSeat, ".credentials.json"))).toEqual(seatBefore);
		ownerUntouched();
	});

	it("asks for a fresh sign-in instead of serving when the owner's token has expired", async () => {
		const slot = cliSlot("owner");
		const { owner, dori } = linkedStore({ "anthropic-subscription": addAccount(emptyCredential(), slot) });
		const ownerSeat = accountDirFor(owner, slot.dirId);
		mkdirSync(ownerSeat, { recursive: true, mode: 0o700 });
		const stale = { claudeAiOauth: { accessToken: "owner-access", expiresAt: Date.now() - 1 } };
		writeFileSync(join(ownerSeat, ".credentials.json"), JSON.stringify(stale), { mode: 0o600 });
		overrideAuthLaneBoundary({
			createStore: () => AuthStorage.create(join(dori, "auth.json")),
			env: () => cliLaneEnv(),
			getAgentDir: () => dori,
			platform: () => "linux",
		});
		const query = vi.fn() as unknown as SdkQuery;

		const drained = (async () => {
			for await (const _ of queryWithAuthLane({
				prompt: "",
				query,
				buildOptions: () => ({}),
				providerSettings: {},
			})) {
				// drain
			}
		})();

		await expect(drained).rejects.toThrow(/claude_sign_in_required/);
		expect(query).not.toHaveBeenCalled();
	});
});
