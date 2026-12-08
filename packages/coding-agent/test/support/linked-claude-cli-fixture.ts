/**
 * A Claude CLI account served from a sign-in store linked to an owner's agent dir (senpi#8193), with every outside
 * dependency faked: the Keychain is an in-memory map keyed by config dir, the SDK query is scripted, every dir is a
 * temp dir. No real Keychain or `~/.claude` is touched.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
} from "../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import type { ClaudeCliKeychainRead } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import type {
	Options,
	SDKMessage,
	SdkQuery,
} from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { cliLaneEnv, cliSlot } from "./claude-cli-test-slots.ts";

export const NOW = 1_800_000_000_000;
const roots: string[] = [];

export function removeLinkedFixtures(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** The fake Keychain: `items` answers per config dir, `read` for any other; `lookups` lists the dirs asked for. */
export type FakeKeychain = {
	read: ClaudeCliKeychainRead | undefined;
	readonly items: Map<string, ClaudeCliKeychainRead>;
	readonly lookups: string[];
	afterRead: (() => void) | undefined;
};

function fakeKeychain(): FakeKeychain {
	return { read: undefined, items: new Map(), lookups: [], afterRead: undefined };
}

function agentDirWithAccount(agentDir: string, name: string): void {
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify({ "anthropic-subscription": addAccount(emptyCredential(), cliSlot(name)) }),
	);
}

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "linked-claude-cli-")));
	roots.push(root);
	return root;
}

function useAgentDir(agentDir: string, keychain: FakeKeychain): void {
	overrideAuthLaneBoundary({
		createStore: () => AuthStorage.create(join(agentDir, "auth.json")),
		env: () => cliLaneEnv(),
		getAgentDir: () => agentDir,
		now: () => NOW,
		readClaudeCliKeychain: async (configDir) => {
			keychain.lookups.push(configDir);
			const read = keychain.items.get(configDir) ?? keychain.read;
			keychain.afterRead?.();
			return read;
		},
	});
}

/**
 * `ownerSeat` is the owner's account dir as the owner's engine spells it; with `symlinkedOwnerParent` the owner's agent
 * dir sits under a linked parent (a symlinked `~/.omo`), so `resolvedSeat` names the same dir by another path.
 */
export function linkedAccount(options: { seat: "dir" | "none"; symlinkedOwnerParent?: boolean }) {
	const slot = cliSlot("owner");
	const root = tempRoot();
	const realOwner = join(root, "real-home", "owner-agent");
	agentDirWithAccount(realOwner, "owner");
	let owner = realOwner;
	if (options.symlinkedOwnerParent === true) {
		symlinkSync(join(root, "real-home"), join(root, "home"));
		owner = join(root, "home", "owner-agent");
	}
	const linked = join(root, "linked-agent");
	mkdirSync(linked, { mode: 0o700 });
	symlinkSync(join(owner, "auth.json"), join(linked, "auth.json"));
	const ownerSeat = accountDirFor(owner, slot.dirId);
	if (options.seat === "dir") mkdirSync(ownerSeat, { recursive: true, mode: 0o700 });
	const keychain = fakeKeychain();
	useAgentDir(linked, keychain);
	const writeLogin = (accessToken: string, expiresAt: number) =>
		writeFileSync(
			join(ownerSeat, ".credentials.json"),
			JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }),
		);
	return {
		root,
		ownerSeat,
		resolvedSeat: accountDirFor(realOwner, slot.dirId),
		linkedSeat: accountDirFor(linked, slot.dirId),
		keychain,
		writeLogin,
	};
}

/** The owner's own agent dir, not linked: its turns run on its own account dir. */
export function ownerAccount() {
	const owner = join(tempRoot(), "owner-agent");
	agentDirWithAccount(owner, "owner");
	const ownerSeat = accountDirFor(owner, cliSlot("owner").dirId);
	mkdirSync(ownerSeat, { recursive: true, mode: 0o700 });
	useAgentDir(owner, fakeKeychain());
	return { ownerSeat };
}

export const ownLogin = { apiProvider: "firstParty", tokenSource: "claude.ai", apiKeySource: "none" };

export type Spawn = { readonly options: Options; readonly env: Record<string, string | undefined> };

/**
 * Spawns whose config dir is `refreshSeat` are refresh runs; `onRefresh` plays the CLI renewing the owner's login. A
 * `stalled` refresh never settles and ignores its abort, as a CLI blocked on a Keychain prompt nobody answers.
 */
export function scriptedQuery(
	refreshSeat: string,
	onRefresh: () => void,
	options: { account?: Record<string, unknown>; stalled?: boolean } = {},
) {
	const refreshes: Spawn[] = [];
	const turns: Spawn[] = [];
	const query: SdkQuery = (input) => {
		const spawn = { options: input.options ?? {}, env: { ...(input.options?.env ?? {}) } };
		const refresh = spawn.env.CLAUDE_CONFIG_DIR === refreshSeat;
		(refresh ? refreshes : turns).push(spawn);
		return {
			initializationResult: async () => ({ account: options.account ?? ownLogin }),
			async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
				if (refresh && options.stalled === true) await new Promise<never>(() => {});
				if (refresh) onRefresh();
				yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
			},
			async interrupt() {},
			close() {},
		} as unknown as ReturnType<SdkQuery>;
	};
	return { query, refreshes, turns };
}

export async function drain(query: SdkQuery): Promise<void> {
	for await (const _ of queryWithAuthLane({
		prompt: "",
		query,
		buildOptions: () => ({ model: "claude-test" }),
		providerSettings: {},
	})) {
		// drain
	}
}
