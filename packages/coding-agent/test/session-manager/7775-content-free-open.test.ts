import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBranchSelection } from "../../src/core/virtual-models.ts";
import { resolveAssistantUsageScope } from "../../src/core/assistant-usage-scope.ts";
import { enginePauseSinceLastTurn, settledRepetitiveTurnPause } from "../../src/core/engine-paused.ts";
import { restartHoldData, restartRelease } from "../../src/core/host-restart-continuation.ts";
import { goalGuardAfter } from "../../src/core/lifecycle-stop.ts";
import { isSkeleton } from "../../src/core/session-entry-skeleton.ts";
import {
	buildSessionContext,
	buildSessionProjection,
	CURRENT_SESSION_VERSION,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "../../src/core/session-manager.ts";
import { sessionOwnership } from "../../src/core/session-move/ownership.ts";
import { RESIDENT_STRING_PREFIX } from "../../src/core/session-resident-store.ts";
import { residentMirror } from "./3968-fixtures.ts";

// senpi#7775: an opened session keeps a content-free index. Every loaded entry, the live window included, is a skeleton:
// the structure the session reads synchronously, with no content of its own. A long uncompacted session of short turns
// (the shape whose open used to retain about its file's size) is the case that matters: its whole file is the window.
const TURNS = 300;

const usage = {
	input: 12,
	output: 34,
	cacheRead: 56,
	cacheWrite: 0,
	totalTokens: 102,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0, total: 0.6 },
};

/** Writes `entries` under a current-version header, each chained to the previous one. */
function writeSession(
	dir: string,
	name: string,
	entries: readonly Record<string, unknown>[],
): { file: string; written: unknown[] } {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: name,
		timestamp: "2026-11-29T00:00:00.000Z",
		cwd: dir,
	};
	let parentId: string | null = null;
	const lines = [JSON.stringify(header)];
	const written: unknown[] = [];
	for (const [index, entry] of entries.entries()) {
		const id = String(entry.id ?? `e${index}`);
		const timestamp = `2026-11-29T00:00:${String(index % 60).padStart(2, "0")}.000Z`;
		const line = { id, parentId, timestamp, ...entry };
		written.push(line);
		lines.push(JSON.stringify(line));
		parentId = id;
	}
	const file = join(dir, `${name}.jsonl`);
	writeFileSync(file, `${lines.join("\n")}\n`);
	return { file, written };
}

function shortTurns(padding: number): Record<string, unknown>[] {
	const contentMark = (kind: string, turn: number) => `${kind}-content-${turn}-${"x".repeat(padding)}`;
	const entries: Record<string, unknown>[] = [];
	for (let turn = 0; turn < TURNS; turn++) {
		entries.push({
			type: "message",
			message: { role: "user", content: contentMark("prompt", turn), timestamp: turn },
		});
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: contentMark("thinking", turn) },
					{
						type: "toolCall",
						id: `call_${turn}`,
						name: "read",
						arguments: { path: contentMark("argument", turn) },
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
		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `call_${turn}`,
				toolName: "read",
				content: [{ type: "text", text: contentMark("result", turn) }],
				details: { lines: contentMark("details", turn) },
				isError: false,
				timestamp: turn,
			},
		});
		entries.push({ type: "custom", customType: "work-custody", data: { note: contentMark("extension", turn) } });
	}
	return entries;
}

const assistant = (stopReason: string, text: string) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "test-model",
	usage,
	stopReason,
	timestamp: 1,
});

/** One branch that walks every synchronous structural reader through each of its cases. */
function structuralBranch(sessionId: string): Record<string, unknown>[] {
	return [
		{ id: "mc", type: "model_change", provider: "openai", modelId: "gpt-test" },
		{ id: "tl", type: "thinking_level_change", thinkingLevel: "high", provider: "openai", modelId: "gpt-test" },
		{ id: "u1", type: "message", message: { role: "user", content: "start the task", timestamp: 1 } },
		{
			id: "a1",
			type: "message",
			message: {
				...assistant("toolUse", "working"),
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				],
			},
		},
		{
			id: "r1",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "bash",
				content: [{ type: "text", text: "cut" }],
				details: { interrupted: true, output: "partial" },
				isError: true,
				timestamp: 1,
			},
		},
		{ id: "ts", type: "custom", customType: "engine-turn-start", data: { customType: "ttsr-injection" } },
		{
			id: "tt",
			type: "custom_message",
			customType: "ttsr-injection",
			content: "stop repeating yourself",
			display: false,
			details: { rules: ["repetitive-turns"] },
		},
		{ id: "a2", type: "message", message: assistant("stop", "done") },
		{ id: "ep", type: "custom", customType: "engine-paused", data: { reason: "repetition" } },
		{
			id: "sr",
			type: "custom_message",
			customType: "session-resumed",
			content: "resume",
			display: false,
			details: { resumeCause: "interrupted" },
		},
		{ id: "a3", type: "message", message: assistant("length", "more") },
		{
			id: "sd",
			type: "custom_message",
			customType: "session_control_delivery",
			content: "from the terminal",
			display: true,
			details: {
				delivery_id: "d1",
				source: "session_control",
				deliverAs: "followUp",
				sender: { kind: "command_line" },
			},
		},
		{ id: "gs", type: "custom", customType: "goal-continuation-stopped", data: { reason: "budget", at: 5 } },
		{ id: "ce1", type: "context_edit", targetId: "u1", replacement: null },
		{ id: "ce2", type: "context_edit", targetId: "a2", replacement: { content: "edited answer" } },
		{ id: "bs", type: "branch_summary", fromId: "a1", summary: "the abandoned path" },
		{
			id: "cp",
			type: "compaction",
			summary: "what happened so far",
			firstKeptEntryId: "a2",
			tokensBefore: 1000,
			details: { retainedMessagePolicy: "omit-unsafe-v1", readFiles: ["a.ts"] },
		},
		{ id: "u2", type: "message", message: { role: "user", content: "next", timestamp: 2 } },
		{ id: "a4", type: "message", message: { ...assistant("error", "failed"), errorMessage: "overloaded" } },
		{ id: "cu", type: "configuration_update", reasoning: { effort: "low" } },
		{
			id: "rl",
			type: "custom",
			customType: "session_released",
			data: { reason: "move", move_id: "m1", target: "t", session_id: sessionId },
		},
	];
}

/** The mirror's entries as JSON, with each line token (which names an index and a line, not content) left out. */
function residentShape(manager: SessionManager): string {
	const entries = residentMirror(manager).filter((entry) => (entry as { type?: unknown }).type !== "session");
	return JSON.stringify(entries, (_key, value: unknown) =>
		typeof value === "string" && value.startsWith(RESIDENT_STRING_PREFIX) ? undefined : value,
	);
}

function projectionShape(projection: SessionProjection) {
	return {
		entries: projection.entries.map((entry) => [entry.sourceEntry.id, entry.messages.map((message) => message.role)]),
		thinkingLevel: projection.thinkingLevel,
		model: projection.model,
	};
}

/** What every synchronous structural reader answers over a branch. */
function structuralAnswers(branch: SessionEntry[]) {
	const leafId = branch.at(-1)?.id ?? null;
	const context = buildSessionContext(branch, leafId);
	const holds = ["interrupted-run", "host-drain"].map((key) => ({
		kind: "session_hold" as const,
		key,
		since: "",
		sourceCounts: {},
	}));
	return {
		projection: projectionShape(buildSessionProjection(branch, leafId)),
		settings: [context.thinkingLevel, context.thinkingSelection, context.model, context.configurationUpdate],
		selection: getBranchSelection(branch, () => undefined),
		paused: enginePauseSinceLastTurn(branch),
		repetitive: settledRepetitiveTurnPause(branch),
		restart: [restartHoldData(true, () => branch, true), restartRelease(holds, () => branch)],
		goalGuard: goalGuardAfter(branch, null),
		compaction: getLatestCompactionEntry(branch)?.id,
		ownership: sessionOwnership(branch),
		usageScopes: branch
			.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
			.map((entry) => resolveAssistantUsageScope(branch, () => buildSessionProjection(branch, leafId), entry.id)),
	};
}

describe("senpi#7775: an opened session keeps a content-free index", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s7775-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps every loaded entry of an uncompacted short-turn session as a skeleton holding none of its content", async () => {
		// given a long session of short turns that never compacted, so the whole file is the live window
		const { file, written } = writeSession(dir, "s7775", shortTurns(40));
		const { file: wordier } = writeSession(dir, "s7775-wordier", shortTurns(400));

		// when it is opened
		const manager = await SessionManager.openAsync(file);
		const wordierManager = await SessionManager.openAsync(wordier);
		try {
			// then every loaded entry is a skeleton, and none of the written content is resident
			const mirror = residentMirror(manager).filter((entry) => (entry as { type?: unknown }).type !== "session");
			expect(mirror).toHaveLength(written.length);
			for (const entry of mirror) expect(isSkeleton(entry as object)).toBe(true);
			expect(JSON.stringify(mirror)).not.toMatch(/(prompt|thinking|argument|result|details|extension)-content-/);
			expect(manager.getResidentStore().size().approxBytes).toBe(0);

			// and what stays resident does not grow with the content: ten times the text keeps the same skeletons
			expect(statSync(wordier).size).toBeGreaterThan(statSync(file).size * 2);
			expect(residentShape(wordierManager)).toBe(residentShape(manager));

			// and every entry reads back exactly as written
			expect((await manager.getEntries()).map((entry) => manager.persistedEntry(entry))).toEqual(written);
		} finally {
			manager.dispose();
			wordierManager.dispose();
		}
	});

	it("answers every synchronous structural reader from skeletons exactly as from the bodies, at every leaf", async () => {
		// given a reopened session whose branch walks each structural reader through its cases
		const { file } = writeSession(dir, "s7775-parity", structuralBranch("s7775-parity"));
		const manager = SessionManager.open(file);
		try {
			const skeletons = manager.getBranchStructure();
			const bodies = await manager.getBranch();
			expect(skeletons.every((entry) => isSkeleton(entry))).toBe(true);
			expect(bodies.some((entry) => isSkeleton(entry))).toBe(false);

			// then each reader answers the same over the skeletons as over the bodies, for every prefix of the branch
			for (let length = 1; length <= bodies.length; length++) {
				expect(structuralAnswers(skeletons.slice(0, length))).toEqual(structuralAnswers(bodies.slice(0, length)));
			}
		} finally {
			manager.dispose();
		}
	});
});
