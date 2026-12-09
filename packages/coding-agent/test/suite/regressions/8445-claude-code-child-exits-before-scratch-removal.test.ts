import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	getSdkBoundary,
	overrideSdkBoundary,
	resetSdkBoundary,
	type SdkQueryHandle,
	type SdkQueryInput,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { claudeCodeChildrenExited, trackClaudeCodeChildren } from "../../helpers/claude-code-child-exit.ts";

// A stand-in for Claude Code's graceful shutdown: after stdin EOF it writes into its config dir, later than the
// close call returns, the way the real CLI flushes `.claude.json` and `sessions/<pid>.json`.
const LATE_WRITER = `
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
process.stdin.resume();
process.stdin.on("end", () => setTimeout(() => {
	const sessions = join(process.env.CLAUDE_CONFIG_DIR, "sessions");
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, process.pid + ".json"), "{}");
}, 150));
`;

const roots: string[] = [];
const children: ChildProcess[] = [];

function fakeClaudeCodeQuery(input: SdkQueryInput): SdkQueryHandle {
	const options = input.options ?? {};
	const child = options.spawnClaudeCodeProcess?.({
		command: process.execPath,
		args: ["-e", LATE_WRITER],
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		signal: new AbortController().signal,
	});
	if (child === undefined) throw new Error("the tracked spawn was not installed");
	children.push(child as ChildProcess);
	return {
		async *[Symbol.asyncIterator]() {},
		interrupt: async () => undefined,
		close: () => child.stdin.end(),
	};
}

async function childExit(): Promise<void> {
	const child = children.at(-1);
	if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
	await once(child, "exit");
}

function openSession(): { root: string; query: SdkQueryHandle } {
	const root = mkdtempSync(join(tmpdir(), "senpi-8445-"));
	roots.push(root);
	overrideSdkBoundary({ query: fakeClaudeCodeQuery });
	trackClaudeCodeChildren();
	const query = getSdkBoundary().query({
		prompt: "",
		options: { cwd: root, env: { CLAUDE_CONFIG_DIR: join(root, "claude-config") } },
	});
	return { root, query };
}

afterEach(async () => {
	await claudeCodeChildrenExited();
	resetSdkBoundary();
	children.length = 0;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("senpi#8445: a test removes its Claude Code scratch tree only after the child exits", () => {
	it("removing the tree right after close races the child's shutdown writes", async () => {
		const { root, query } = openSession();

		query.close();
		rmSync(root, { recursive: true, force: true });
		await childExit();

		expect(existsSync(join(root, "claude-config", "sessions"))).toBe(true);
	});

	it("waiting for the child's exit first leaves nothing behind", async () => {
		const { root, query } = openSession();

		query.close();
		await claudeCodeChildrenExited();
		rmSync(root, { recursive: true, force: true });
		await childExit();

		expect(existsSync(root)).toBe(false);
	});
});
