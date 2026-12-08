import { afterEach, expect, it, vi } from "vitest";
import { runSessionStopHandlers } from "../../src/core/extensions/session-stop-emit.ts";

// oh-my-openagent#14390 with the #14354 lesson: a stop never hangs on one owner.

afterEach(() => {
	vi.useRealTimers();
});

it("records an owner that never answers or throws as failed and still runs every later owner", async () => {
	vi.useFakeTimers();
	const reached: string[] = [];
	const stopping = runSessionStopHandlers(
		[
			{ extensionPath: "<test:hung>", call: () => new Promise(() => {}) },
			{
				extensionPath: "<test:throws>",
				call: () => {
					throw new Error("child store is locked");
				},
			},
			{ extensionPath: "<test:nothing>", call: () => undefined },
			{
				extensionPath: "<test:answers>",
				call: () => {
					reached.push("answers");
					return { stopped: [{ kind: "child", id: "c1" }], failed: [] };
				},
			},
		],
		{ warnMs: 0, timeoutMs: 1_000 },
	);
	await vi.advanceTimersByTimeAsync(1_000);
	const report = await stopping;
	expect(reached).toEqual(["answers"]);
	expect(report.owners.map((owner) => [owner.extensionPath, owner.stopped.length, owner.failed.length])).toEqual([
		["<test:hung>", 0, 1],
		["<test:throws>", 0, 1],
		["<test:answers>", 1, 0],
	]);
	expect(report.owners[1]?.failed[0]?.reason).toBe("child store is locked");
});

it("records an answer with a malformed item as failed instead of passing it to the report", async () => {
	const report = await runSessionStopHandlers(
		[
			{ extensionPath: "<test:empty-item>", call: () => ({ stopped: [{}], failed: [] }) },
			{ extensionPath: "<test:no-reason>", call: () => ({ stopped: [], failed: [{ kind: "child", id: "c1" }] }) },
			{
				extensionPath: "<test:throwing-getter>",
				call: () => ({
					get stopped(): never {
						throw new Error("revoked");
					},
					failed: [],
				}),
			},
			{
				extensionPath: "<test:ok>",
				call: () => ({ stopped: [{ kind: "child", id: "c2", label: "sync" }], failed: [] }),
			},
		],
		{ warnMs: 0, timeoutMs: 1_000 },
	);
	expect(report.owners).toEqual([
		{
			extensionPath: "<test:empty-item>",
			stopped: [],
			failed: [
				{
					kind: "extension",
					id: "<test:empty-item>",
					reason: "the session_stop handler answered something that is not a stop report",
				},
			],
		},
		{
			extensionPath: "<test:no-reason>",
			stopped: [],
			failed: [
				{
					kind: "extension",
					id: "<test:no-reason>",
					reason: "the session_stop handler answered something that is not a stop report",
				},
			],
		},
		{
			extensionPath: "<test:throwing-getter>",
			stopped: [],
			failed: [
				{
					kind: "extension",
					id: "<test:throwing-getter>",
					reason: "the session_stop handler answered something that is not a stop report",
				},
			],
		},
		{ extensionPath: "<test:ok>", stopped: [{ kind: "child", id: "c2", label: "sync" }], failed: [] },
	]);
});
