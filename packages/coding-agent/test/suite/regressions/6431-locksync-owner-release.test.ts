// senpi#6431: the synchronous proper-lockfile callers (auth storage, settings, the two trust stores) removed their lock
// by path on release. A holder whose process stalled past the stale bound inside its critical section (a suspend) and
// was taken over then deleted the next holder's lock, so a third holder could take it while the second was writing.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileAuthStorageBackend } from "../../../src/core/auth-storage.ts";
import { lockSyncOwnerChecked } from "../../../src/core/file-lock.ts";
import { FileSettingsStorage, getSettingsPath } from "../../../src/core/settings-manager.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = fs.mkdtempSync(join(tmpdir(), "senpi-6431-"));
	roots.push(root);
	return root;
}

/** What a stale takeover leaves behind while the first holder is stalled: the next holder's lock and token. */
function takeOver(lockDir: string): void {
	fs.rmSync(`${lockDir}.owner`, { force: true });
	fs.rmdirSync(lockDir);
	fs.mkdirSync(lockDir);
	fs.writeFileSync(`${lockDir}.owner`, "next-holder");
}

function expectNextHolderKept(lockDir: string): void {
	expect(fs.statSync(lockDir).isDirectory()).toBe(true);
	expect(fs.readFileSync(`${lockDir}.owner`, "utf8")).toBe("next-holder");
}

it("auth storage leaves the next holder's lock in place when it was taken over inside withLock", () => {
	const authPath = join(scratch(), "auth.json");
	const storage = new FileAuthStorageBackend(authPath);

	storage.withLock(() => {
		takeOver(`${authPath}.lock`);
		return { result: undefined };
	});

	expectNextHolderKept(`${authPath}.lock`);
});

it("settings storage leaves the next holder's lock in place when it was taken over inside withLock", () => {
	const root = scratch();
	const agentDir = join(root, "agent");
	fs.mkdirSync(agentDir);
	const storage = new FileSettingsStorage(root, agentDir, root);
	const settingsPath = getSettingsPath(root, agentDir, "global", root);
	const lockDir = `${settingsPath}.lock`;
	let calls = 0;

	// The first call runs before the lock; a write landing meanwhile makes withLock re-merge under the lock, which is
	// the critical section the takeover has to hit.
	storage.withLock("global", () => {
		calls += 1;
		if (calls === 1) fs.writeFileSync(settingsPath, '{"theme":"dark"}');
		else takeOver(lockDir);
		return '{"theme":"light"}';
	});

	expect(calls).toBe(2);
	expectNextHolderKept(lockDir);
});

it("a lockfilePath lock (the trust stores' form) leaves the next holder's lock in place after a takeover", () => {
	const dir = scratch();
	const lockPath = join(dir, "trust.json.lock");
	const release = lockSyncOwnerChecked(dir, { realpath: false, lockfilePath: lockPath });

	takeOver(lockPath);
	release();

	expectNextHolderKept(lockPath);
});

it("a holder that kept its lock removes the lock and its own token on release", () => {
	const dir = scratch();
	const lockPath = join(dir, "trust.json.lock");
	const release = lockSyncOwnerChecked(dir, { realpath: false, lockfilePath: lockPath });
	expect(fs.readFileSync(`${lockPath}.owner`, "utf8")).toMatch(/^[0-9a-f]{32}$/);

	release();

	expect(fs.readdirSync(dir)).toEqual([]);
});
