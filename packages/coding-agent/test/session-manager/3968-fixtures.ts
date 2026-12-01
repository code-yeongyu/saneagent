import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionManager } from "../../src/core/session-manager.ts";

// senpi#3968 fixtures: a session whose every entry carries one escaped body long enough to be paged.
export const ESCAPED_TURNS = 50;
export const escaped = (turn: number) =>
	`${turn}\tconst label = "tool \\"out\\"";\n// C:\\work\\f-${turn}.ts — ü 한\n`.repeat(400);

/** One escaped tool-result body per entry, each long enough to be paged. */
export function writeEscapedSession(dir: string): string {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s3968e", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
	];
	let parentId: string | null = null;
	for (let turn = 0; turn < ESCAPED_TURNS; turn++) {
		const id = (turn + 1).toString(16).padStart(8, "0");
		const message = {
			role: "toolResult",
			toolCallId: `call-${turn}`,
			toolName: "read",
			content: [{ type: "text", text: escaped(turn) }],
			isError: false,
			timestamp: 1,
		};
		lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message }));
		parentId = id;
	}
	const file = join(dir, "2026-01-01T00-00-00-000Z_s3968e.jsonl");
	writeFileSync(file, `${lines.join("\n")}\n`);
	return file;
}

export function residentMirror(manager: SessionManager): unknown[] {
	return (manager as unknown as { fileEntries: unknown[] }).fileEntries;
}

export function longestString(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (typeof value !== "object" || value === null) return 0;
	let longest = 0;
	for (const item of Object.values(value)) longest = Math.max(longest, longestString(item));
	return longest;
}
