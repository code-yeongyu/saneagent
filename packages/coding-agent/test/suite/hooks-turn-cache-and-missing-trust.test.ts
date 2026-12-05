import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import hooksExtension from "../../src/core/extensions/builtin/hooks/index.ts";
import type { HooksSyncFs } from "../../src/core/extensions/builtin/hooks/hook-state-cache.ts";
import type { ExtensionAPI, ExtensionContext, LoadedHookSources } from "../../src/core/extensions/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHooksHost(cwd: string, agentDir: string) {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => Promise<unknown>)[]>();
	const notifications: { message: string; level?: string }[] = [];
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		events: { on() {} },
		registerCommand() {},
		sendMessage() {},
	} as unknown as ExtensionAPI;

	const sources: LoadedHookSources = {
		agentDir,
		cwd,
		globalHookSourcePaths: [],
		globalHooksPath: join(agentDir, "hooks.json"),
		preSessionHookSourcePaths: [],
		projectHookSourcePaths: [],
		projectHooksPath: join(cwd, ".senpi", "hooks.json"),
		runtimeHookSourcePaths: [],
	};

	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, ...(level === undefined ? {} : { level }) });
			},
		},
		sessionManager: {
			getSessionId: () => "l12-session",
			getSessionFile: () => join(agentDir, "session.jsonl"),
		},
		isProjectTrusted: () => true,
		isIdle: () => true,
		getLoadedHookSources: () => sources,
	} as unknown as ExtensionContext;

	return {
		pi,
		ctx,
		notifications,
		async emit(event: string, payload: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
	};
}

describe("L12 builtin hooks mtime caching and missing-source trust filtering (senpi#8072)", () => {
	it("performs zero synchronous fs calls on tool_call and tool_result inside a turn and skips re-reads when mtime is unchanged", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-l12-fs-"));
		tempDirs.push(root);
		const cwd = join(root, "ws");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".senpi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(cwd, ".senpi", "hooks.json"), JSON.stringify({ hooks: {} }), "utf8");

		let syncFsCalls = 0;
		let readCalls = 0;
		const wrappedFs: HooksSyncFs = {
			existsSync(path) {
				syncFsCalls += 1;
				return existsSync(path);
			},
			statSync(path) {
				syncFsCalls += 1;
				try {
					const stat = statSync(path);
					return { mtimeMs: stat.mtimeMs, size: stat.size };
				} catch {
					return undefined;
				}
			},
			readFileSync(path) {
				syncFsCalls += 1;
				readCalls += 1;
				return existsSync(path) ? readFileSync(path, "utf-8") : undefined;
			},
		};

		const host = makeHooksHost(cwd, agentDir);
		hooksExtension(host.pi, { fs: wrappedFs });

		await host.emit("turn_start", { turnIndex: 0 });
		const callsAfterTurn0Start = syncFsCalls;
		const readsAfterTurn0Start = readCalls;

		for (let i = 0; i < 5; i++) {
			await host.emit("tool_call", {
				type: "tool_call",
				toolCallId: `tc-${i}`,
				toolName: "read",
				input: { path: "a" },
			});
			await host.emit("tool_result", {
				type: "tool_result",
				toolCallId: `tc-${i}`,
				toolName: "read",
				input: { path: "a" },
				content: [{ type: "text", text: "ok" }],
				details: {},
				isError: false,
			});
		}

		expect(callsAfterTurn0Start).toBeGreaterThan(0);
		expect(syncFsCalls).toBe(callsAfterTurn0Start);
		await host.emit("turn_end", { turnIndex: 0 });

		await host.emit("turn_start", { turnIndex: 1 });
		expect(readCalls).toBe(readsAfterTurn0Start);
		await host.emit("turn_end", { turnIndex: 1 });
	});

	it("ignores trust entries whose source file is missing on read and warns only once", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-l12-trust-"));
		tempDirs.push(root);
		const cwd = join(root, "ws");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".senpi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const staleHooks: Record<string, unknown> = {};
		for (let i = 0; i < 22; i++) {
			staleHooks[`hk_missing_${i}`] = {
				enabled: true,
				trustedHash: `sha256:${"a".repeat(64)}`,
				scope: "global",
				sourcePath: join(root, `deleted-plugin-${i}`, "hooks.json"),
				commandPreview: "echo stale",
				updatedAt: "2026-12-01T00:00:00.000Z",
			};
		}
		writeFileSync(join(agentDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks: staleHooks }), "utf8");

		const host = makeHooksHost(cwd, agentDir);
		hooksExtension(host.pi);

		await host.emit("turn_start", { turnIndex: 0 });
		await host.emit("turn_end", { turnIndex: 0 });

		const statePath = join(agentDir, "hooks-state.json");
		const bumped = new Date(Date.now() + 10_000);
		utimesSync(statePath, bumped, bumped);
		await host.emit("turn_start", { turnIndex: 1 });
		await host.emit("turn_end", { turnIndex: 1 });

		const missingWarnings = host.notifications.filter(
			(n) => n.level === "warning" && /missing|source|longer exists/i.test(n.message),
		);
		expect(missingWarnings).toHaveLength(1);
	});
});
