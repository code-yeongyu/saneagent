import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";

const hooks = vi.hoisted(() => ({
	beforeClose: undefined as (() => void) | undefined,
	afterWrite: undefined as ((data: string) => Promise<void>) | undefined,
	beforeWrite: undefined as ((data: string) => void) | undefined,
	writeFails: undefined as Error | undefined,
}));

vi.mock("fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			const handle = await real.open(...args);
			const writeFile = handle.writeFile.bind(handle);
			handle.writeFile = (async (data: string) => {
				hooks.beforeWrite?.(data);
				const failure = hooks.writeFails;
				if (failure === undefined) {
					await writeFile(data);
					await hooks.afterWrite?.(data);
					return;
				}
				hooks.writeFails = undefined;
				await writeFile(data.slice(0, Math.floor(data.length / 2)));
				throw failure;
			}) as typeof handle.writeFile;
			const close = handle.close.bind(handle);
			handle.close = async () => {
				hooks.beforeClose?.();
				await close();
			};
			return handle;
		},
	};
});

const roots: string[] = [];

afterEach(() => {
	hooks.beforeClose = undefined;
	hooks.afterWrite = undefined;
	hooks.beforeWrite = undefined;
	hooks.writeFails = undefined;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function freshSession(): { manager: SessionManager; file: string } {
	const root = mkdtempSync(join(tmpdir(), "senpi-header-write-"));
	roots.push(root);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("no session file");
	return { manager, file };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

function linesOnDisk(file: string): Record<string, unknown>[] {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

function idsOnDisk(file: string): string[] {
	return linesOnDisk(file)
		.filter((line) => line.type !== "session")
		.map((line) => String(line.id));
}

describe("persistHeaderNow's asynchronous header write", () => {
	// #8195 R15.1: the real unbound JSONL writer and the live manager are independently observed.
	it.each([
		{ disposition: "answer", refuse: false },
		{ disposition: "answer", refuse: true },
		{ disposition: "action", refuse: false },
		{ disposition: "action", refuse: true },
	])(
		"does not issue a durable $disposition receipt while the header drain is held (refuse=$refuse)",
		async ({ disposition, refuse }) => {
			const { manager, file } = freshSession();
			const header = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const failure = new Error("fixture: authoritative message append refused");
			hooks.afterWrite = async () => {
				hooks.afterWrite = undefined;
				header.resolve();
				await release.promise;
			};
			const firstWrite = manager.persistHeaderNow();
			const firstVerdict = firstWrite.then(
				() => undefined,
				(error: unknown) => error,
			);
			let receiptIssued = false;
			try {
				await header.promise;
				const candidate: AssistantMessage =
					disposition === "answer"
						? assistant("settled answer")
						: {
								...assistant("unused"),
								stopReason: "toolUse",
								content: [
									{ type: "toolCall", id: "declared-one", name: "read", arguments: { path: "notes.md" } },
								],
							};
				const ack = manager.appendSettlementMessage(candidate).then(
					(value) => {
						receiptIssued = true;
						return { value };
					},
					(error: unknown) => ({ error }),
				);
				const live = manager.getMessageEntryPosition(candidate);
				expect(live).toBeDefined();
				const entry = await manager.getEntry(live?.entryId ?? "");
				expect(entry).toMatchObject({ type: "message", message: candidate });
				expect(manager.getLeafId()).toBe(live?.entryId);
				expect(idsOnDisk(file)).toEqual([]);
				expect(receiptIssued).toBe(false);
				if (refuse)
					hooks.beforeWrite = () => {
						throw failure;
					};
				release.resolve();
				if (refuse) {
					expect(await firstVerdict).toBe(failure);
					expect(await ack).toEqual({ error: failure });
					expect(receiptIssued).toBe(false);
					expect(existsSync(file)).toBe(false);
				} else {
					expect(await firstVerdict).toBeUndefined();
					expect(await ack).toMatchObject({
						value: { kind: "durable", entryId: live?.entryId, order: live?.order },
					});
					expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
					expect(linesOnDisk(file).at(-1)).toMatchObject({
						id: live?.entryId,
						parentId: null,
						message: candidate,
					});
				}
			} finally {
				release.resolve();
				await firstVerdict;
			}
		},
	);

	it("writes the entries persisted while its file handle closes before the transcript counts as flushed", async () => {
		const { manager, file } = freshSession();
		manager.appendCustomEntry("before", { n: 0 });
		hooks.beforeClose = () => {
			hooks.beforeClose = undefined;
			manager.appendCustomEntry("during-close", { n: 1 });
		};
		await manager.persistHeaderNow();
		expect(manager.isTranscriptFlushed()).toBe(true);
		manager.appendCustomEntry("after", { n: 2 });
		expect(linesOnDisk(file).map((line) => (line.type === "session" ? "session" : line.customType))).toEqual([
			"session",
			"before",
			"during-close",
			"after",
		]);
	});

	it("owns the file while it runs: an assistant message appended meanwhile lands once, in order", async () => {
		const { manager, file } = freshSession();
		// A setup entry stays buffered: the first user message itself would flush the file (#10000).
		manager.appendCustomEntry("setup", { n: 0 });
		hooks.beforeClose = () => {
			hooks.beforeClose = undefined;
			manager.appendMessage(assistant("a1-during-close"));
		};

		await manager.persistHeaderNow();
		manager.appendMessage({ role: "user", content: "u2", timestamp: 2 });

		expect(manager.isTranscriptFlushed()).toBe(true);
		expect(idsOnDisk(file)).toEqual((await manager.getEntries()).map((entry) => entry.id));
		expect(
			(await manager.getEntries()).map((entry) => (entry.type === "message" ? entry.message.role : entry.type)),
		).toEqual(["custom", "assistant", "user"]);
	});

	it("removes the file it part-wrote when it fails, so the next write persists every entry memory holds", async () => {
		const { manager, file } = freshSession();
		// A setup entry stays buffered: the first user message itself would flush the file (#10000).
		manager.appendCustomEntry("setup", { n: 0 });
		manager.appendCustomEntry("pad", { text: "y".repeat(400) });
		hooks.writeFails = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

		const headerWrite = manager.persistHeaderNow();
		manager.appendMessage(assistant("a1-in-flight"));
		await expect(headerWrite).rejects.toMatchObject({ code: "ENOSPC" });

		expect(existsSync(file)).toBe(false);
		expect(manager.isTranscriptFlushed()).toBe(false);
		manager.appendMessage(assistant("a2-after-space-returns"));
		expect(manager.isTranscriptFlushed()).toBe(true);
		expect(idsOnDisk(file)).toEqual((await manager.getEntries()).map((entry) => entry.id));
		expect(await manager.getEntries()).toHaveLength(4);
	});
});
