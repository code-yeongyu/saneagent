import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { armLifetimeBinding } from "../../src/modes/rpc/host-lifetime-binding.ts";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hopDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "fifo-open-"));
	chmodSync(dir, 0o700);
	roots.push(dir);
	return dir;
}

// senpi#3816 review (L5): the host opens the lifetime FIFO with O_NOFOLLOW and accepts only a FIFO owned by this user
// with mode 0600. Anything else at that path is refused: a regular file there would read EOF and stop the host.
describe("lifetime FIFO open", () => {
	it.each(["regular file", "symlink to a FIFO", "FIFO with mode 0644"] as const)("refuses a %s", (kind) => {
		const dir = hopDir();
		const path = join(dir, "lifetime.fifo");
		if (kind === "regular file") writeFileSync(path, "", { mode: 0o600 });
		else if (kind === "symlink to a FIFO") {
			execFileSync("mkfifo", ["-m", "600", join(dir, "real.fifo")]);
			symlinkSync(join(dir, "real.fifo"), path);
		} else execFileSync("mkfifo", ["-m", "644", path]);
		const gone = vi.fn();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const stop = armLifetimeBinding({ lifetimeFifo: path }, gone, vi.fn(), "linux");
		stop?.();
		expect(stop).toBeUndefined();
		expect(gone).not.toHaveBeenCalled();
		// senpi#4170: a refused binding is visible, so a misconfigured or tampered hop does not fall back silently.
		const lines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes(path));
		expect(lines).toEqual([expect.stringMatching(/lifetime FIFO .* refused \(.+\)/)]);
	});

	it("accepts this user's 0600 FIFO", () => {
		const path = join(hopDir(), "lifetime.fifo");
		execFileSync("mkfifo", ["-m", "600", path]);
		const stop = armLifetimeBinding({ lifetimeFifo: path }, vi.fn(), vi.fn(), "linux");
		try {
			expect(stop).toBeTypeOf("function");
		} finally {
			stop?.();
		}
	});
});
