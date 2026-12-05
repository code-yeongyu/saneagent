import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../../src/config.ts";
import hooksExtension from "../../src/core/extensions/builtin/hooks/index.ts";
import type { HooksSyncFs } from "../../src/core/extensions/builtin/hooks/hook-state-cache.ts";
import type { ExtensionAPI, ExtensionContext, LoadedHookSources } from "../../src/core/extensions/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHooksHost(cwd: string, agentDir: string, initialSources?: Partial<LoadedHookSources>) {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => Promise<unknown>)[]>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const notifications: { message: string; level?: string }[] = [];
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		events: { on() {} },
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;

	let sources: LoadedHookSources = {
		agentDir,
		cwd,
		globalHookSourcePaths: [],
		globalHooksPath: join(agentDir, "hooks.json"),
		preSessionHookSourcePaths: [],
		projectHookSourcePaths: [],
		projectHooksPath: join(cwd, CONFIG_DIR_NAME, "hooks.json"),
		runtimeHookSourcePaths: [],
		...initialSources,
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
		reload: async () => {},
		getLoadedHookSources: () => sources,
	} as unknown as ExtensionContext;

	return {
		pi,
		ctx,
		notifications,
		setSources(next: Partial<LoadedHookSources>) {
			sources = { ...sources, ...next };
		},
		async runCommand(name: string, args: string) {
			const handler = commands.get(name);
			if (!handler) throw new Error(`missing command ${name}`);
			await handler(args, ctx);
		},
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
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "hooks.json"), JSON.stringify({ hooks: {} }), "utf8");
		writeFileSync(
			join(agentDir, "hooks-state.json"),
			JSON.stringify({
				version: 1,
				hooks: {
					hk_missing_via_fs: {
						enabled: true,
						trustedHash: `sha256:${"b".repeat(64)}`,
						scope: "global",
						sourcePath: join(root, "vanished", "hooks.json"),
						commandPreview: "echo vanished",
						updatedAt: "2026-12-01T00:00:00.000Z",
					},
				},
			}),
			"utf8",
		);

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
		expect(host.notifications.filter((n) => n.message.includes("no longer exists"))).toHaveLength(1);
		await host.emit("turn_end", { turnIndex: 0 });

		await host.emit("turn_start", { turnIndex: 1 });
		expect(readCalls).toBe(readsAfterTurn0Start);
		await host.emit("turn_end", { turnIndex: 1 });

		// Moving a source path between preSession and runtime scopes must change the fingerprint and reload.
		const extraPath = join(root, "extra-hooks.json");
		writeFileSync(extraPath, JSON.stringify({ hooks: {} }), "utf8");
		host.setSources({ preSessionHookSourcePaths: [extraPath], runtimeHookSourcePaths: [] });
		await host.emit("turn_start", { turnIndex: 2 });
		const readsAfterPreSession = readCalls;
		await host.emit("turn_end", { turnIndex: 2 });
		host.setSources({ preSessionHookSourcePaths: [], runtimeHookSourcePaths: [extraPath] });
		await host.emit("turn_start", { turnIndex: 3 });
		expect(readCalls).toBeGreaterThan(readsAfterPreSession);
		await host.emit("turn_end", { turnIndex: 3 });
	});

	it("invalidates cached trust state after /hooks trust|disable|enable even with unchanged size and mtime", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-l12-mutate-"));
		tempDirs.push(root);
		const cwd = join(root, "ws");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "hooks.json"),
			JSON.stringify({
				hooks: {
					PreToolUse: [{ matcher: "read", hooks: [{ type: "command", command: "echo hi" }] }],
				},
			}),
			"utf8",
		);
		const statePath = join(cwd, CONFIG_DIR_NAME, "hooks-state.json");
		const host = makeHooksHost(cwd, agentDir);
		hooksExtension(host.pi);

		await host.runCommand("hooks", "list");
		const listMsg = host.notifications.at(-1)?.message ?? "";
		const hookId = /hk_\S+/.exec(listMsg)?.[0];
		expect(hookId).toBeDefined();
		if (hookId === undefined) throw new Error(`expected hook id in: ${listMsg}`);

		// Trust the hook, pin hooks-state.json mtime, then disable & restore exact mtime to simulate same-ms write.
		await host.runCommand("hooks", `trust ${hookId}`);
		const pinnedMtime = statSync(statePath).mtime;
		await host.emit("turn_start", { turnIndex: 0 });
		await host.emit("turn_end", { turnIndex: 0 });

		await host.runCommand("hooks", `disable ${hookId}`);
		utimesSync(statePath, pinnedMtime, pinnedMtime);

		await host.runCommand("hooks", "list");
		const afterDisable = host.notifications.at(-1)?.message ?? "";
		expect(afterDisable).toContain("disabled:true");
	});

	it("ignores trust entries whose source file is missing on read and warns only once", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-l12-trust-"));
		tempDirs.push(root);
		const cwd = join(root, "ws");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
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
