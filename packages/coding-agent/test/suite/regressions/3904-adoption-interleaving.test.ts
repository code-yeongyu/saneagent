// senpi#3904 adoption against a second writer of the same file: the first write the adopting manager attempts is
// intercepted, so another manager's append (or an injected failure) lands at exactly that point, with no timing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import fsPromises, { type FileHandle, open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";

const probe: {
	armed: boolean;
	beforeWrite: (() => void) | undefined;
	fail: NodeJS.ErrnoException | undefined;
	torn: boolean;
	/** Refuses the write that follows a torn one: the device stays full. */
	failRest: NodeJS.ErrnoException | undefined;
	refuseNext: NodeJS.ErrnoException | undefined;
	/** Runs once, as that refusal is delivered: after the torn bytes landed, before the adoption ends their line. */
	beforeRefusal: (() => void) | undefined;
	/** Runs once, at the adopting manager's next truncate or close: the moment it used to cut its own bytes. */
	atCut: (() => void) | undefined;
} = {
	armed: false,
	beforeWrite: undefined,
	fail: undefined,
	torn: false,
	failRest: undefined,
	refuseNext: undefined,
	beforeRefusal: undefined,
	atCut: undefined,
};

function atCut(): void {
	const run = probe.atCut;
	probe.atCut = undefined;
	run?.();
}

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
		if (probe.refuseNext) {
			const refusal = probe.refuseNext;
			probe.refuseNext = undefined;
			const before = probe.beforeRefusal;
			probe.beforeRefusal = undefined;
			before?.();
			return Promise.reject(refusal);
		}
		// A short write: the kernel takes half the bytes and reports the count.
		if (intercept() && probe.torn && Buffer.isBuffer(args[0])) {
			probe.refuseNext = probe.failRest;
			const [buffer, offset = 0, length = args[0].length, position] = args as [Buffer, number?, number?, number?];
			return call.call(this, buffer, offset, Math.floor((length - offset) / 2), position);
		}
		return call.apply(this, args);
	} as FileHandle["write"]);
	const truncate = prototype.truncate;
	vi.spyOn(prototype, "truncate").mockImplementation(function (this: FileHandle, ...args: unknown[]) {
		atCut();
		return (truncate as (...a: unknown[]) => Promise<void>).apply(this, args);
	} as FileHandle["truncate"]);
	// close() is not on the shared prototype, so each handle the session opens gets the hook.
	const openFile = fsPromises.open;
	vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof openFile>) => {
		const opened = await openFile(...args);
		const close = opened.close;
		opened.close = function (this: FileHandle) {
			atCut();
			return close.call(this);
		};
		return opened;
	});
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
	Object.assign(probe, {
		armed: false,
		beforeWrite: undefined,
		fail: undefined,
		torn: false,
		failRest: undefined,
		refuseNext: undefined,
		beforeRefusal: undefined,
		atCut: undefined,
	});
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

// The other manager appends at exactly the point where the adoption used to cut its own bytes (its truncate), or, when
// it no longer cuts, just before it closes its handle. Every byte that manager committed must still be in the file.
function contentsOf(path: string): string[] {
	return readFileSync(path, "utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				return [(JSON.parse(line) as { message?: { content?: string } }).message?.content ?? ""];
			} catch {
				return [];
			}
		});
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
	// Nothing is cut: the adoption's entry stays after the other manager's, which is kept whole.
	expect(readFileSync(path, "utf8").startsWith(theirs)).toBe(true);
	expect(contentsOf(path)).toEqual(["", "committed by the other manager", "adopting"]);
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

it("a short adoption write is completed, and the next entry lands after it once", async () => {
	const { adopting, path, header } = adoptingAndOtherManager();
	Object.assign(probe, { armed: true, torn: true });
	adopting.appendMessage({ role: "user", content: "first", timestamp: 1 });
	await adopting.transcriptCommitted();
	adopting.appendMessage({ role: "user", content: "retry", timestamp: 2 });
	await adopting.transcriptCommitted();
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	expect(lines[0]).toBe(header.trimEnd());
	expect(lines.slice(1).map((line) => JSON.parse(line).message.content)).toEqual(["first", "retry"]);
});

it("a torn adoption write never cuts an entry another manager appends while the adoption recovers", async () => {
	const { adopting, other, path, header } = adoptingAndOtherManager();
	let committed = "";
	Object.assign(probe, {
		armed: true,
		torn: true,
		failRest: Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
		beforeWrite: () => {
			probe.atCut = () => {
				other.appendMessage({ role: "user", content: "committed while the adoption recovered", timestamp: 1 });
				committed = readFileSync(path, "utf8");
			};
		},
	});
	adopting.appendMessage({ role: "user", content: "adopting", timestamp: 2 });
	await expect(adopting.transcriptCommitted()).rejects.toThrow("transcript_not_committed");
	expect(committed.length).toBeGreaterThan(header.length);
	const after = readFileSync(path, "utf8");
	expect(after.startsWith(committed)).toBe(true);
	expect(after.startsWith(header)).toBe(true);
	expect(contentsOf(path)).toContain("committed while the adoption recovered");
});

it("an entry another manager appends between a torn adoption write and its line end still loads", async () => {
	const { adopting, other, path, header } = adoptingAndOtherManager();
	let committed = "";
	Object.assign(probe, {
		armed: true,
		torn: true,
		failRest: Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
		beforeRefusal: () => {
			other.appendMessage({ role: "user", content: "committed after the torn bytes", timestamp: 1 });
			committed = readFileSync(path, "utf8");
		},
	});
	adopting.appendMessage({ role: "user", content: "adopting", timestamp: 2 });
	await expect(adopting.transcriptCommitted()).rejects.toThrow("transcript_not_committed");
	// The other manager's entry landed right after the adoption's fragment, before the adoption ended that line.
	expect(committed.startsWith(header)).toBe(true);
	expect(committed.endsWith("\n")).toBe(true);
	expect(readFileSync(path, "utf8").startsWith(committed)).toBe(true);
	const reopened = SessionManager.open(path, dirname(path), dirname(path));
	const contents = (await reopened.getEntries()).flatMap((entry) =>
		entry.type === "message" && "content" in entry.message ? [entry.message.content] : [],
	);
	expect(contents).toEqual(["committed after the torn bytes"]);
});

it("a write that landed after another manager's entry is never cut while that manager appends again", async () => {
	const { adopting, other, path } = adoptingAndOtherManager();
	let committed = "";
	Object.assign(probe, {
		armed: true,
		beforeWrite: () => {
			other.appendMessage({ role: "user", content: "first by the other manager", timestamp: 1 });
			probe.atCut = () => {
				other.appendMessage({ role: "user", content: "newest by the other manager", timestamp: 3 });
				committed = readFileSync(path, "utf8");
			};
		},
	});
	adopting.appendMessage({ role: "user", content: "adopting", timestamp: 2 });
	await expect(adopting.transcriptCommitted()).rejects.toMatchObject({
		cause: { code: "session_transcript_advanced" },
	});
	expect(readFileSync(path, "utf8").startsWith(committed)).toBe(true);
	expect(contentsOf(path)).toEqual(
		expect.arrayContaining(["first by the other manager", "newest by the other manager"]),
	);
});
