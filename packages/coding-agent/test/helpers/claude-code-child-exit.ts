import { type ChildProcessByStdio, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import {
	getSdkBoundary,
	overrideSdkBoundary,
} from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";

type ClaudeCodeChild = ChildProcessByStdio<Writable, Readable, null>;

const live = new Set<ClaudeCodeChild>();

/**
 * senpi#8445: `closeSession` ends a resident Claude Code child through the SDK's graceful close (stdin EOF, then the
 * CLI's own shutdown), which returns before the child exits. The child keeps writing into its `CLAUDE_CONFIG_DIR`
 * (`.claude.json`, `sessions/<pid>.json`, the project transcript) for tens of milliseconds afterwards, so a test that
 * removes that tree right after closing races the writes. Tracking spawns every child the way the SDK's local spawn
 * does (stderr is not read by senpi), so teardown can wait for each one to exit before removing the tree.
 */
export function trackClaudeCodeChildren(): void {
	const { query } = getSdkBoundary();
	overrideSdkBoundary({
		query: (input) => query({ ...input, options: { ...input.options, spawnClaudeCodeProcess: spawnTracked } }),
	});
}

function spawnTracked(options: SpawnOptions): ClaudeCodeChild {
	const child = spawn(options.command, options.args, {
		cwd: options.cwd,
		env: options.env,
		signal: options.signal,
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
	});
	live.add(child);
	child.once("exit", () => live.delete(child));
	return child;
}

function exited(child: ClaudeCodeChild): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

export async function claudeCodeChildrenExited(timeoutMs = 10_000): Promise<void> {
	const signal = AbortSignal.timeout(timeoutMs);
	await Promise.all(
		[...live].map(async (child) => {
			if (exited(child)) return;
			try {
				await once(child, "exit", { signal });
			} catch (error) {
				if (!signal.aborted) throw error;
				throw new Error(`Claude Code child ${child.pid} still running ${timeoutMs} ms after its session closed`);
			}
		}),
	);
}
