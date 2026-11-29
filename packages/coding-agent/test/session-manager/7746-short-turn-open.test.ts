import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_SESSION_VERSION, SessionManager } from "../../src/core/session-manager.ts";
import { longestString, residentMirror } from "./3968-fixtures.ts";

// senpi#7746: a long session of short turns (sub-KiB prompts, answers, tool calls and results) must open as a
// content-free index too. Before, only strings of at least 1 KiB were paged, so such a session kept about its file's
// size resident. Its history before the latest compaction is read only through whole-history reads, so it is kept as
// stubs (ids, type, timestamp, page token): bounded per entry, never by the text. Every entry still reads back exactly.
const TURNS = 400;
// The compaction keeps this many turns in the live window; every turn before it is history.
const KEPT_TURNS = 5;
// A stub's serialized size: its ids, type, timestamp and token, ~150 bytes; this fixture writes ~400 bytes per entry.
const STUB_BYTES = 200;
const PAGED_MIN_CHARS = 1024;

const usage = {
	input: 12,
	output: 34,
	cacheRead: 56,
	cacheWrite: 0,
	totalTokens: 102,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0, total: 0.6 },
};

function shortTurnSession(dir: string): { file: string; written: unknown[] } {
	const file = join(dir, "short-turns.jsonl");
	const written: unknown[] = [];
	const lines = [
		JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "s7746",
			timestamp: "2026-11-29T00:00:00.000Z",
			cwd: dir,
		}),
	];
	let parentId: string | null = null;
	const push = (entry: Record<string, unknown>) => {
		written.push(entry);
		lines.push(JSON.stringify(entry));
		parentId = String(entry.id);
	};
	for (let turn = 0; turn < TURNS; turn++) {
		const at = `2026-11-29T00:${String(turn % 60).padStart(2, "0")}:00.000Z`;
		push({
			type: "message",
			id: `u${turn}`,
			parentId,
			timestamp: at,
			message: {
				role: "user",
				content: `turn ${turn}: please open src/module-${turn}.ts, read what it exports, and tell me in one line what it does and which caller depends on it`,
				timestamp: turn,
			},
		});
		push({
			type: "message",
			id: `a${turn}`,
			parentId,
			timestamp: at,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: `Reading it now for turn ${turn}, then I will summarize the module briefly.` },
					{
						type: "toolCall",
						id: `call_${turn}`,
						name: "read",
						arguments: { path: `src/module-${turn}.ts`, limit: 80 },
						runtimeItemKey: `blk:a${turn}:1`,
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test-model",
				usage,
				stopReason: "toolUse",
				timestamp: turn,
			},
		});
		push({
			type: "message",
			id: `r${turn}`,
			parentId,
			timestamp: at,
			message: {
				role: "toolResult",
				toolCallId: `call_${turn}`,
				toolName: "read",
				content: [
					{
						type: "text",
						text: `export const value${turn} = ${turn}; // a short module body under one KiB, turn ${turn}`,
					},
				],
				isError: false,
				timestamp: turn,
			},
		});
	}
	push({
		type: "compaction",
		id: "c0",
		parentId,
		timestamp: "2026-11-29T01:00:00.000Z",
		summary: "The user asked for one-line summaries of each module; every module was read and summarized.",
		firstKeptEntryId: `u${TURNS - KEPT_TURNS}`,
		tokensBefore: 123456,
	});
	writeFileSync(file, `${lines.join("\n")}\n`);
	return { file, written };
}

function heldHistory(manager: SessionManager): readonly object[] {
	return (manager as unknown as { pagedHistory: { entries: object[] } | null }).pagedHistory?.entries ?? [];
}

describe("senpi#7746: a short-turn session opens as a content-free index", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s7746-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps a compacted short-turn history as stubs, and reads every entry back exactly", async () => {
		// given a long session of short turns, compacted near its end
		const { file, written } = shortTurnSession(dir);

		// when it is opened
		const manager = await SessionManager.openAsync(file);
		try {
			// then its history before the kept window holds no text, only a bounded stub per entry
			const history = heldHistory(manager);
			const windowIds = new Set(residentMirror(manager).map((entry) => (entry as { id?: unknown }).id));
			const trimmed = history.filter((entry) => !windowIds.has((entry as { id?: unknown }).id));
			expect(trimmed.length).toBeGreaterThan((TURNS - KEPT_TURNS) * 3 - 1);
			const stubBytes = Buffer.byteLength(JSON.stringify(trimmed)) / trimmed.length;
			expect(stubBytes).toBeLessThan(STUB_BYTES);
			expect(stubBytes).toBeLessThan(statSync(file).size / written.length / 2);
			for (const entry of trimmed) expect(Object.keys(entry).length).toBeLessThanOrEqual(5);

			// and every entry reads back exactly as written, its persisted call keys included
			expect((await manager.getEntries()).map((entry) => manager.persistedEntry(entry))).toEqual(written);
		} finally {
			manager.dispose();
		}
	});

	it("keeps each reopened assistant's tool call parts by id at their content index", async () => {
		// given a reopened session whose assistant turns made calls
		const { file } = shortTurnSession(dir);
		const manager = await SessionManager.openAsync(file);
		try {
			// when the session reads its branch structurally (as a tool result appended after a restart does)
			const assistant = manager.getBranchStructure().find((entry) => entry.id === `a${TURNS - 1}`);

			// then the call's part is still there by id at its index, with its fields
			const message = assistant?.type === "message" ? assistant.message : undefined;
			const content = message && "content" in message ? message.content : undefined;
			expect(Array.isArray(content) ? content[1] : undefined).toMatchObject({
				type: "toolCall",
				id: `call_${TURNS - 1}`,
				name: "read",
			});
			expect(longestString(assistant)).toBeLessThan(PAGED_MIN_CHARS);
		} finally {
			manager.dispose();
		}
	});
});
