import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";

// senpi#8168: after each compaction the resident mirror kept every delivered `custom_message` and every per-turn custom
// state entry from before the kept window, so a long-lived session's mirror grew with its age instead of its window.

const assistant = (text: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: "openai-completions" as const,
	provider: "p",
	model: "m",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: 0,
});

function compactedRounds(manager: SessionManager, from: number, to: number): void {
	for (let round = from; round < to; round++) {
		let lastUser = "";
		for (let turn = 0; turn < 3; turn++) {
			lastUser = manager.appendMessage({ role: "user", content: `round ${round} turn ${turn}`, timestamp: 0 });
			for (let delivery = 0; delivery < 4; delivery++)
				manager.appendCustomMessageEntry("session_control_delivery", `delivery ${round}.${turn}.${delivery}`, true);
			manager.appendCustomEntry("engine-turn-start", { round, turn });
			manager.appendCustomEntry("my-ext.state", { round, turn });
			manager.appendMessage(assistant(`answer ${round}.${turn}`));
		}
		if (round === 0) manager.appendLabelChange(lastUser, "first round");
		manager.appendCompaction(`summary ${round}`, lastUser, 1000);
	}
}

const ofKind = (entries: readonly SessionEntry[], customType: string) =>
	entries.filter((entry) => entry.type === "custom" && entry.customType === customType);
const resident = async (manager: SessionManager) => {
	const branch = await manager.getBranch();
	return { entries: branch.length, bytes: JSON.stringify(branch).length };
};

describe("senpi#8168 resident mirror after compactions", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const session = () => {
		const dir = mkdtempSync(join(tmpdir(), "s8168-mirror-"));
		dirs.push(dir);
		return { dir, manager: SessionManager.create(dir, dir) };
	};

	it("holds the same resident branch after 30 compactions as after 3", async () => {
		const { manager } = session();
		compactedRounds(manager, 0, 3);
		const early = await resident(manager);
		compactedRounds(manager, 3, 30);
		const late = await resident(manager);

		expect(late.entries).toBe(early.entries);
		expect(late.bytes).toBeLessThan(early.bytes * 1.1);
	});

	it("keeps the newest marker of each kind and every label before the window, and no delivered message", async () => {
		const { manager } = session();
		compactedRounds(manager, 0, 6);
		const branch = await manager.getBranch();
		const latest = branch.findLast((entry) => entry.type === "compaction");
		const firstKept = latest?.type === "compaction" ? latest.firstKeptEntryId : "";
		const beforeWindow = branch.slice(
			0,
			branch.findIndex((entry) => entry.id === firstKept),
		);

		expect(beforeWindow.filter((entry) => entry.type === "custom_message")).toEqual([]);
		expect(ofKind(beforeWindow, "my-ext.state").map((entry) => entry.type === "custom" && entry.data)).toEqual([
			{ round: 5, turn: 1 },
		]);
		expect(beforeWindow.filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(manager.getLabel(beforeWindow.find((entry) => entry.type === "label")?.targetId ?? "")).toBe(
			"first round",
		);
	});

	it("leaves the whole history in the file, and a reopen keeps what the live trim kept", async () => {
		const { dir, manager } = session();
		compactedRounds(manager, 0, 6);
		const live = (await manager.getBranch()).map((entry) => entry.id);
		const file = manager.getSessionFile() ?? "";

		const history = await manager.getEntries();
		expect(history.filter((entry) => entry.type === "custom_message")).toHaveLength(6 * 3 * 4);
		expect(ofKind(history, "my-ext.state")).toHaveLength(6 * 3);

		const reopened = SessionManager.open(file, dir);
		expect((await reopened.getBranch()).map((entry) => entry.id)).toEqual(live);
	});
});
