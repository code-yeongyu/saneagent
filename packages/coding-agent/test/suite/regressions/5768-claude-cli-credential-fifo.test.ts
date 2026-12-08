/**
 * senpi#5768: the claude CLI credential file is checked, then opened. A FIFO swapped in between the two steps must
 * be refused by the post-open check instead of blocking the open (and with it every later usage poll in the
 * process). The swap is made deterministic by doing it inside the check itself. Tokens are dummy strings.
 */
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const swap = vi.hoisted(() => ({ target: undefined as string | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const { execFileSync } = await import("node:child_process");
	const { unlinkSync: unlink } = await import("node:fs");
	return {
		...actual,
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			const stats = await actual.lstat(...args);
			if (swap.target !== undefined && String(args[0]) === swap.target) {
				unlink(swap.target);
				execFileSync("mkfifo", [swap.target]);
				swap.target = undefined;
			}
			return stats;
		},
	};
});

const { readClaudeCliLogin } =
	await import("../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts");

const NOW = 1_800_000_000_000;
const roots: string[] = [];
const fifos: string[] = [];
afterEach(() => {
	swap.target = undefined;
	// A read still blocked on a FIFO (the unfixed open) is released by opening the write end once.
	for (const fifo of fifos.splice(0)) {
		try {
			closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
		} catch {}
		try {
			unlinkSync(fifo);
		} catch {}
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("reading the claude CLI credential file (#5768)", () => {
	it("refuses a credential file swapped for a FIFO after it was checked, without blocking", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-5768-fifo-"));
		roots.push(root);
		const accountDir = join(root, "account");
		mkdirSync(accountDir);
		const file = join(accountDir, ".credentials.json");
		writeFileSync(
			file,
			JSON.stringify({ claudeAiOauth: { accessToken: "dummy-token", expiresAt: NOW + 3_600_000 } }),
		);
		swap.target = file;
		fifos.push(file);

		const deadline = new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 2_000).unref());
		expect(await Promise.race([readClaudeCliLogin(accountDir, NOW), deadline])).toEqual({ kind: "unreadable" });
	});
});
