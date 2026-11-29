import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_SESSION_VERSION, SessionManager } from "../../src/core/session-manager.ts";
import { longestString, residentMirror } from "./3968-fixtures.ts";

// senpi#7746: a session made of short turns (sub-KiB prompts, answers, tool calls and results) must also open as a
// content-free index. Before, only strings of at least 1 KiB were paged, so such a session kept about its file's size.
// What stays per entry is a skeleton (ids, types, roles, usage, a tool call's id): it is bounded per entry, never by
// the text, and every entry reads back exactly as written.
const TURNS = 400;
// A skeleton's serialized size per entry: this fixture's turns write ~700 bytes per entry, its skeletons ~300.
const MIRROR_BYTES_PER_ENTRY = 400;
const MAX_RESIDENT_STRING = 64;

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
	writeFileSync(file, `${lines.join("\n")}\n`);
	return { file, written };
}

describe("senpi#7746: a short-turn session opens as a per-entry skeleton", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s7746-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps no body resident and a bounded skeleton per entry, then reads every entry back exactly", async () => {
		// given a session file of short turns
		const { file, written } = shortTurnSession(dir);

		// when it is opened
		const manager = await SessionManager.openAsync(file);
		try {
			// then no text of it stays in memory, and what stays is bounded per entry, not by the file's bytes
			const mirror = residentMirror(manager);
			const entries = written.length;
			expect(longestString(mirror)).toBeLessThanOrEqual(MAX_RESIDENT_STRING);
			expect(Buffer.byteLength(JSON.stringify(mirror)) / entries).toBeLessThan(MIRROR_BYTES_PER_ENTRY);
			expect(statSync(file).size / entries).toBeGreaterThan(MIRROR_BYTES_PER_ENTRY);
			expect(manager.getResidentStoreStats().pagedCount).toBe(entries);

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

			// then the call's part is still there by id at its index, while its text and arguments stay on disk
			const message = assistant?.type === "message" ? assistant.message : undefined;
			const content = message && "content" in message ? message.content : undefined;
			expect(Array.isArray(content) ? content[1] : undefined).toEqual({ type: "toolCall", id: `call_${TURNS - 1}` });
			expect(longestString(assistant)).toBeLessThanOrEqual(MAX_RESIDENT_STRING);
		} finally {
			manager.dispose();
		}
	});
});
