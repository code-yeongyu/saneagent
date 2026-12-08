// senpi#3904 adoption against a second writer of the same file: the first write the adopting manager attempts is
// intercepted, so another manager's append (or an injected failure) lands at exactly that point, with no timing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import fsPromises, { type FileHandle, open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";

const probe: {
	armed: boolean;
	beforeWrite: (() => void) | undefined;
	fail: NodeJS.ErrnoException | undefined;
	torn: boolean;
} = { armed: false, beforeWrite: undefined, fail: undefined, torn: false };

function intercept(): boolean {
	if (!probe.armed) return false;
	probe.armed = false;
	probe.beforeWrite?.();
	if (probe.fail) throw probe.fail;
	return true;
}

beforeAll(async () => {
	const dir = mkdtempSync(join(tmpdir(), "adoption-handle-"));
	const handle = await open(join(dir, "probe"), "w");
	const prototype = Object.getPrototypeOf(handle) as FileHandle;
	await handle.close();
	rmSync(dir, { recursive: true, force: true });
	const write = prototype.write;
	vi.spyOn(prototype, "write").mockImplementation(function (this: FileHandle, ...args: unknown[]) {
		const call = write as (...a: unknown[]) => ReturnType<FileHandle["write"]>;
		// A short write: the kernel takes half the bytes and reports the count.
		if (intercept() && probe.torn && Buffer.isBuffer(args[0])) {
			const [buffer, offset = 0, length = args[0].length, position] = args as [Buffer, number?, number?, number?];
			return call.call(this, buffer, offset, Math.floor((length - offset) / 2), position);
		}
		return call.apply(this, args);
	} as FileHandle["write"]);
	const appendFile = fsPromises.appendFile;
	vi.spyOn(fsPromises, "appendFile").mockImplementation(async (path, data, options) => {
		if (intercept() && probe.torn && typeof data === "string") {
			// A write that stops part-way: half the bytes land, then the device refuses the rest.
			await appendFile(path, data.slice(0, Math.floor(data.length / 2)), options);
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		}
		return appendFile(path, data, options);
	});
	syncBuiltinESMExports();
	return () => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	};
});

const dirs: string[] = [];
afterEach(() => {
	Object.assign(probe, { armed: false, beforeWrite: undefined, fail: undefined, torn: false });
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function adoptingAndOtherManager() {
	const dir = mkdtempSync(join(tmpdir(), "adoption-interleaving-"));
	dirs.push(dir);
	const adopting = SessionManager.create(dir, dir);
	const path = adopting.getSessionFile();
	if (!path) throw new Error("expected a minted session path");
	const other = SessionManager.open(path, dir, dir);
	return { adopting, other, path, header: readFileSync(path, "utf8") };
}

it("does not append after an entry another manager committed once the header was validated", async () => {
	const { adopting, other, path, header } = adoptingAndOtherManager();
	let theirs = "";
	Object.assign(probe, {
		armed: true,
		beforeWrite: () => {
			other.appendMessage({ role: "user", content: "committed by the other manager", timestamp: 1 });
			theirs = readFileSync(path, "utf8");
		},
	});
	adopting.appendMessage({ role: "user", content: "adopting", timestamp: 2 });
	await expect(adopting.transcriptCommitted()).rejects.toMatchObject({
		cause: { code: "session_transcript_advanced" },
	});
	expect(theirs.length).toBeGreaterThan(header.length);
	expect(readFileSync(path, "utf8")).toBe(theirs);
});

it("a failed adoption append never removes another manager's committed entry", async () => {
	const { adopting, other, path, header } = adoptingAndOtherManager();
	let theirs = "";
	Object.assign(probe, {
		armed: true,
		beforeWrite: () => {
			other.appendMessage({ role: "user", content: "committed by the other manager", timestamp: 1 });
			theirs = readFileSync(path, "utf8");
		},
		fail: Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
	});
	adopting.appendMessage({ role: "user", content: "adopting", timestamp: 2 });
	await expect(adopting.transcriptCommitted()).rejects.toThrow("transcript_not_committed");
	expect(theirs.length).toBeGreaterThan(header.length);
	expect(readFileSync(path, "utf8")).toBe(theirs);
});

it("a torn adoption append is cut back to the header, and the next entry lands everything once", async () => {
	const { adopting, path, header } = adoptingAndOtherManager();
	Object.assign(probe, { armed: true, torn: true });
	adopting.appendMessage({ role: "user", content: "first", timestamp: 1 });
	await expect(adopting.transcriptCommitted()).rejects.toThrow("transcript_not_committed");
	expect(readFileSync(path, "utf8")).toBe(header);
	adopting.appendMessage({ role: "user", content: "retry", timestamp: 2 });
	await adopting.transcriptCommitted();
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	expect(lines[0]).toBe(header.trimEnd());
	expect(lines.slice(1).map((line) => JSON.parse(line).message.content)).toEqual(["first", "retry"]);
});
