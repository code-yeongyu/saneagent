import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireHostEnsureLock, hostEnsureLockTarget } from "../../../src/modes/rpc/host-ensure-lock.ts";

// The endpoint ensure lock lived in ONE directory under the shared temp dir, created by the first OS user with no
// mode: every other user of the computer then failed to start an engine (EACCES), and a name planted there by another
// user was followed. The lock directory must be this user's own, private, and never a planted entry.
describe.skipIf(process.platform === "win32")("the host ensure lock directory", () => {
	const savedTmpdir = process.env.TMPDIR;
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "host-lock-dir-"));
		process.env.TMPDIR = root;
	});
	afterEach(() => {
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
		rmSync(root, { recursive: true, force: true });
	});

	it("is a 0700 directory of this user, tightened when it was left loose", async () => {
		const directory = dirname(hostEnsureLockTarget("/tmp/x.sock"));
		mkdirSync(directory, { mode: 0o777 });

		const release = await acquireHostEnsureLock("/tmp/x.sock", 1000);
		await release();

		const stat = statSync(directory);
		expect(stat.mode & 0o777).toBe(0o700);
		expect(stat.uid).toBe(process.getuid?.());
	});

	it("refuses a symlink planted at its name, writing nothing through it", async () => {
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		const directory = dirname(hostEnsureLockTarget("/tmp/x.sock"));
		symlinkSync(elsewhere, directory);

		await expect(acquireHostEnsureLock("/tmp/x.sock", 1000)).rejects.toThrow("host_lock_dir_unsafe");
		expect(lstatSync(directory).isSymbolicLink()).toBe(true);
		expect(readdirSync(elsewhere)).toEqual([]);
	});
});
