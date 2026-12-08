// senpi#3904 adoption against a second writer of the same file: the first write the adopting manager attempts is
// intercepted, so another manager's append (or an injected failure) lands at exactly that point, with no timing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";

const probe = vi.hoisted(
	() =>
		({ path: undefined, beforeWrite: undefined, fail: undefined, torn: false }) as {
			path: string | undefined;
			beforeWrite: (() => void) | undefined;
			fail: NodeJS.ErrnoException | undefined;
			torn: boolean;
		},
);

const interceptedFsPromises = vi.hoisted(
	() => async (importOriginal: () => Promise<typeof import("node:fs/promises")>) => {
		const actual = await importOriginal();
		const intercept = (path: unknown): boolean => {
			if (probe.path === undefined || path !== probe.path) return false;
			probe.path = undefined;
			probe.beforeWrite?.();
			if (probe.fail) throw probe.fail;
			return true;
		};
		const appendFile: typeof actual.appendFile = async (path, data, options) => {
			if (intercept(path) && probe.torn && typeof data === "string") {
				// A write that stops part-way: half the bytes land, then the device refuses the rest.
				await actual.appendFile(path, data.slice(0, Math.floor(data.length / 2)), options);
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			}
			return actual.appendFile(path, data, options);
		};
		const open = (async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const path = args[0];
			return new Proxy(handle, {
				get(target, key) {
					if (key === "write") {
						return async (
							buffer: Buffer,
							offset = 0,
							length = buffer.length - offset,
							position?: number | null,
						) => {
							// A short write: the kernel takes half the bytes and reports the count.
							if (intercept(path) && probe.torn) {
								const { bytesWritten } = await target.write(buffer, offset, Math.floor(length / 2), position);
								return { bytesWritten, buffer };
							}
							return target.write(buffer, offset, length, position);
						};
					}
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		}) as typeof actual.open;
		return { ...actual, default: { ...actual, appendFile, open }, appendFile, open };
	},
);
vi.mock("node:fs/promises", interceptedFsPromises);
vi.mock("fs/promises", interceptedFsPromises);

const dirs: string[] = [];
afterEach(() => {
	Object.assign(probe, { path: undefined, beforeWrite: undefined, fail: undefined, torn: false });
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
		path,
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
		path,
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
	Object.assign(probe, { path, torn: true });
	adopting.appendMessage({ role: "user", content: "first", timestamp: 1 });
	await expect(adopting.transcriptCommitted()).rejects.toThrow("transcript_not_committed");
	expect(readFileSync(path, "utf8")).toBe(header);
	adopting.appendMessage({ role: "user", content: "retry", timestamp: 2 });
	await adopting.transcriptCommitted();
	const lines = readFileSync(path, "utf8").trimEnd().split("\n");
	expect(lines[0]).toBe(header.trimEnd());
	expect(lines.slice(1).map((line) => JSON.parse(line).message.content)).toEqual(["first", "retry"]);
});
