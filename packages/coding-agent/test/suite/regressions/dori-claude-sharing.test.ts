import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { readClaudeCliKeychainToken } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import type { SDKMessage, SdkQuery } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { cliLaneEnv, cliSlot } from "../../support/claude-cli-test-slots.ts";

const now = 5_000_000;
const accessToken = "fake-owner-access";
const ownerItem = (expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } });

it.skipIf(process.platform === "win32")(
	"reads the spelled owner item per attempt, then uses only the Dori slot after unshare",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "dcs-"));
		const owner = join(root, "owner");
		const dori = join(root, "dori");
		const socket = join(root, "share.sock");
		const authFile = join(dori, "auth.json");
		const slot = cliSlot("test");
		const expectedService = `Claude Code-credentials-${createHash("sha256")
			.update(accountDirFor(owner, slot.dirId).normalize("NFC"))
			.digest("hex")
			.slice(0, 8)}`;
		let shared = true;
		let replyOwner = owner;
		let requests = 0;
		const keychainCalls: string[][] = [];
		const queryEnvironments: NonNullable<Parameters<SdkQuery>[0]["options"]>["env"][] = [];
		const server = createServer((request, response) => {
			requests++;
			const valid = request.method === "GET" && request.url === "/v1/claude-sharing";
			response.writeHead(!valid ? 404 : shared ? 200 : 204).end(valid && shared ? replyOwner : undefined);
		});
		try {
			await mkdir(join(root, "real-owner"));
			await symlink(join(root, "real-owner"), owner);
			await mkdir(dori);
			const auth = JSON.stringify({ "anthropic-subscription": addAccount(emptyCredential(), slot) });
			await writeFile(join(owner, "auth.json"), auth);
			await symlink(join(owner, "auth.json"), authFile);
			await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
			let item = ownerItem(now + 1);
			overrideAuthLaneBoundary({
				createStore: () => AuthStorage.create(authFile),
				getAgentDir: () => dori,
				env: () => ({
					...cliLaneEnv(),
					OMO_DORI_CLAUDE_SHARING_SOCKET: socket,
					OMO_DORI_CLAUDE_OWNER_AGENT_DIR: owner,
				}),
				platform: () => "darwin",
				now: () => now,
				readClaudeCliKeychainToken: (configDir, time) =>
					readClaudeCliKeychainToken(configDir, time, {
						platform: "darwin",
						user: () => "qa",
						run: async (args) => {
							keychainCalls.push([...args]);
							expect(args.slice(0, 5)).toEqual(["find-generic-password", "-a", "qa", "-s", expectedService]);
							return args.includes("-w") ? item : "the item exists";
						},
					}),
			});
			const query: SdkQuery = ({ options }) => {
				queryEnvironments.push(options?.env);
				return {
					async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
						yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
					},
					async interrupt() {},
					close() {},
				};
			};
			const attempt = async () => {
				for await (const _ of queryWithAuthLane({
					prompt: "",
					query,
					buildOptions: () => ({}),
					providerSettings: {},
				})) {
					// Drain the fake query.
				}
			};

			await attempt();
			expect(queryEnvironments[0]?.CLAUDE_CODE_OAUTH_TOKEN).toBe(accessToken);
			expect(queryEnvironments[0]?.CLAUDE_CONFIG_DIR).toBe(accountDirFor(dori, slot.dirId));
			expect(queryEnvironments[0]?.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();

			for (const arbitraryPath of [join(root, "another-owner"), "relative/owner", `${root}/dori/../owner`]) {
				replyOwner = arbitraryPath;
				await expect(attempt()).rejects.toThrow("claude_sharing_unavailable");
				expect(keychainCalls).toHaveLength(2);
				expect(queryEnvironments).toHaveLength(1);
			}
			replyOwner = owner;
			item = ownerItem(now - 1);
			await expect(attempt()).rejects.toThrow("This computer's sign-in needs a refresh");
			expect(queryEnvironments).toHaveLength(1);
			expect(keychainCalls).toHaveLength(4);
			expect(await readFile(join(owner, "auth.json"), "utf8")).toBe(auth);

			shared = false;
			await unlink(authFile);
			await writeFile(authFile, auth);
			await attempt();
			expect(queryEnvironments).toHaveLength(2);
			expect(queryEnvironments[1]?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
			expect(keychainCalls).toHaveLength(4);
			expect(requests).toBe(6);

			await new Promise<void>((resolve) => server.close(() => resolve()));
			await expect(attempt()).rejects.toThrow("Could not check this computer's sign-in sharing");
			expect(queryEnvironments).toHaveLength(2);
			expect(keychainCalls).toHaveLength(4);
		} finally {
			resetAuthLaneBoundary();
			if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(root, { recursive: true, force: true });
		}
	},
);

it.skipIf(process.platform !== "darwin")(
	"reads a stale synthetic item from an isolated keychain without changing it",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "dcs-kc-"));
		const keychain = join(root, "temporary.keychain");
		const item = ownerItem(now - 1);
		const configDir = join(root, "owner", "claude");
		const service = `Claude Code-credentials-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
		const security = (args: readonly string[]) =>
			execFileSync("/usr/bin/security", args, { timeout: 5_000, encoding: "utf8" });
		try {
			security(["create-keychain", "-p", "temporary-test-only", keychain]);
			security(["unlock-keychain", "-p", "temporary-test-only", keychain]);
			security(["add-generic-password", "-a", "qa", "-s", service, "-w", item, "-T", "/usr/bin/security", keychain]);
			expect(
				await readClaudeCliKeychainToken(configDir, () => now, {
					platform: "darwin",
					user: () => "qa",
					run: async (args) => security([...args, keychain]),
				}),
			).toEqual({ kind: "stale" });
			expect(security(["find-generic-password", "-a", "qa", "-s", service, "-w", keychain]).trim()).toBe(item);
		} finally {
			try {
				security(["delete-keychain", keychain]);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	},
);
