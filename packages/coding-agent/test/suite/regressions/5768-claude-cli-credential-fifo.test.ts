/**
 * senpi#5768: the claude CLI credential file is checked, then opened. A FIFO swapped in between the two steps must
 * be refused by the post-open check instead of blocking the open (and with it every later usage poll in the
 * process). The swap is made deterministic by taking the check's stats first, swapping, then reading as checked.
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, lstatSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFileAsChecked } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";

const roots: string[] = [];
const fifos: string[] = [];
afterEach(() => {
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
		const file = join(root, ".credentials.json");
		writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "dummy-token" } }));
		const checked = lstatSync(file);
		unlinkSync(file);
		execFileSync("mkfifo", [file]);
		fifos.push(file);

		const deadline = new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 2_000).unref());
		expect(await Promise.race([readFileAsChecked(file, checked), deadline])).toBeUndefined();
	});

	it("reads the very file that was checked", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-5768-file-"));
		roots.push(root);
		const file = join(root, ".credentials.json");
		writeFileSync(file, "dummy");
		expect(await readFileAsChecked(file, lstatSync(file))).toBe("dummy");
	});
});
