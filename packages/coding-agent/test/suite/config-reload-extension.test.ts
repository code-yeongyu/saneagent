import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../src/core/event-bus.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import configReloadExtension, {
	type ConfigReloadExtensionOptions,
} from "../../src/core/extensions/builtin/config-reload/index.ts";
import type { ConfigReloadLogger } from "../../src/core/extensions/builtin/config-reload/log.ts";
import {
	CONFIG_WATCH_CHANGED,
	CONFIG_WATCH_READY,
	CONFIG_WATCH_REGISTER,
	CONFIG_WATCH_REJECTED,
	CONFIG_WATCH_RELOADED,
} from "../../src/core/extensions/builtin/config-reload/protocol.ts";
import {
	createFsWatchEventSource,
	type WatchEventListener,
} from "../../src/core/extensions/builtin/config-reload/watch-engine.ts";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import type {
	ExtensionAPI,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionMode,
	ExtensionUIContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../../src/core/extensions/types.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestExtensionsResult } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

type Deferred = {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
};

type WatchProbe = {
	readonly subscribe: ConfigReloadExtensionOptions["subscribe"];
	readonly subscribeCalls: readonly string[];
	emit(path: string, filename: string | null): void;
	activeListenerCount(path: string): number;
};

type FixtureOptions = {
	readonly settingsContent?: string;
	readonly settingsFileName?: "settings.json" | "settings.jsonc";
	readonly withReload?: boolean;
	readonly reload?: () => Promise<void>;
	readonly extraFactories?: Array<(pi: ExtensionAPI) => void>;
};

type Fixture = {
	readonly harness: Harness;
	readonly agentDir: string;
	readonly settingsPath: string;
	readonly watches: WatchProbe;
	readonly notifications: string[];
	readonly reload: ReturnType<typeof vi.fn>;
	readonly events: EventBus;
};

type RecordedHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;

type ManualExtension = {
	readonly api: ExtensionAPI;
	readonly handlers: Map<string, RecordedHandler[]>;
};

function createDeferred(): Deferred {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	if (!resolve) throw new Error("Deferred resolver was not initialized");
	return { promise, resolve };
}

function createWatchProbe(): WatchProbe {
	const listeners = new Map<string, Set<WatchEventListener>>();
	const subscribeCalls: string[] = [];
	return {
		subscribe: (path, listener) => {
			subscribeCalls.push(path);
			const set = listeners.get(path) ?? new Set<WatchEventListener>();
			set.add(listener);
			listeners.set(path, set);
			return () => {
				set.delete(listener);
			};
		},
		subscribeCalls,
		emit: (path, filename) => {
			for (const listener of listeners.get(path) ?? []) listener("change", filename);
		},
		activeListenerCount: (path) => listeners.get(path)?.size ?? 0,
	};
}

function commandActions(reload: () => Promise<void>): ExtensionCommandContextActions {
	return {
		waitForIdle: async () => {},
		newSession: async () => ({ cancelled: false }),
		fork: async () => ({ cancelled: false }),
		navigateTree: async () => ({ cancelled: false }),
		editAssistantMessage: async () => ({ cancelled: false }),
		editUserMessage: async () => ({ cancelled: false }),
		switchSession: async () => ({ cancelled: false }),
		reload,
	};
}

function ui(notify: (message: string, type?: "info" | "warning" | "error") => void): ExtensionUIContext {
	return { notify } as unknown as ExtensionUIContext;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value)}\n`, "utf-8");
}

async function settleChange(fixture: Fixture, path: string, filename: string | null): Promise<void> {
	fixture.watches.emit(path, filename);
	await vi.advanceTimersByTimeAsync(200);
	await Promise.resolve();
	await Promise.resolve();
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
	const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-extension-"));
	agentDirs.push(agentDir);
	const settingsPath = join(agentDir, options.settingsFileName ?? "settings.json");
	writeFileSync(settingsPath, options.settingsContent ?? '{"theme":"dark"}\n', "utf-8");
	const watches = createWatchProbe();
	const notifications: string[] = [];
	const reload = vi.fn(options.reload ?? (async () => {}));
	let events: EventBus | undefined;
	const harness = await createHarness({
		extensionFactories: [
			(pi: ExtensionAPI) => {
				events = pi.events;
				configReloadExtension(pi, { agentDir, subscribe: watches.subscribe });
			},
			...(options.extraFactories ?? []),
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({
		...(options.withReload === false ? {} : { commandContextActions: commandActions(reload) }),
		mode: "tui",
		uiContext: ui((message) => notifications.push(message)),
	});
	if (!events) throw new Error("Expected config reload extension event bus");
	return { harness, agentDir, settingsPath, watches, notifications, reload, events };
}

function createManualExtension(bus: EventBus): ManualExtension {
	const handlers = new Map<string, RecordedHandler[]>();
	const api = {
		events: bus,
		on: (event: string, handler: RecordedHandler) => {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
	} as unknown as ExtensionAPI;
	return { api, handlers };
}

async function invoke(
	handlers: ReadonlyMap<string, readonly RecordedHandler[]>,
	eventName: string,
	event: unknown,
	ctx: ExtensionContext,
	index = -1,
): Promise<void> {
	const handler = handlers.get(eventName)?.at(index);
	if (!handler) throw new Error(`Missing ${eventName} handler`);
	await handler(event, ctx);
}

function fakeContext(options: {
	readonly cwd: string;
	readonly mode?: ExtensionMode;
	readonly notify?: (message: string) => void;
	readonly requestReload?: () => Promise<void>;
	readonly isCompacting?: () => boolean;
}): ExtensionContext {
	return {
		cwd: options.cwd,
		mode: options.mode ?? "tui",
		ui: ui((message) => options.notify?.(message)),
		isIdle: () => true,
		hasPendingMessages: () => false,
		isProjectTrusted: () => true,
		isCompacting: options.isCompacting ?? (() => false),
		requestReload: options.requestReload,
	} as unknown as ExtensionContext;
}

function silentLogger(): ConfigReloadLogger {
	return {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	} as unknown as ConfigReloadLogger;
}

type VetoState = { active: boolean; readonly reason: string };

function vetoExtensionFactory(state: VetoState): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("session_before_reload", () => (state.active ? { cancel: true, reason: state.reason } : undefined));
	};
}

const harnesses: Harness[] = [];
const agentDirs: string[] = [];

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	for (const directory of agentDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("config reload builtin extension", () => {
	it("is registered by default before final MCP and loads without diagnostics", async () => {
		const configReloadIndex = builtinExtensions.findIndex((extension) => extension.id === "config-reload");
		const mcpIndex = builtinExtensions.findIndex((extension) => extension.id === "mcp");
		expect(configReloadIndex).toBeGreaterThanOrEqual(0);
		expect(mcpIndex).toBeGreaterThan(configReloadIndex);

		const configReload = builtinExtensions[configReloadIndex];
		if (!configReload) throw new Error("config-reload builtin was not registered");
		const registrationDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-registration-"));
		agentDirs.push(registrationDir);
		const extensionsResult = await createTestExtensionsResult(
			[{ factory: configReload.factory, path: "<builtin:config-reload>" }],
			registrationDir,
		);
		expect(extensionsResult.errors).toEqual([]);
	});

	it("requests one reload and notifies when an idle settings file changes", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();

		writeFileSync(fixture.settingsPath, '{"theme":"light"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.some((message) => message.startsWith("Hot-reloading:"))).toBe(true);
	});

	it("requests one reload for a valid JSONC settings change", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({
			settingsFileName: "settings.jsonc",
			settingsContent: '{ // initial\n "theme": "dark",\n}\n',
		});

		writeFileSync(fixture.settingsPath, '{ /* changed */\n "theme": "light",\n}\n');
		await settleChange(fixture, fixture.agentDir, "settings.jsonc");

		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.some((message) => message.startsWith("Hot-reloading:"))).toBe(true);
	});

	it("ignores a same-byte settings rewrite", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();

		writeFileSync(fixture.settingsPath, '{"theme":"dark"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toEqual([]);
	});

	it("defers a busy reload and flushes after the harness settles", async () => {
		vi.useFakeTimers();
		const started = createDeferred();
		const release = createDeferred();
		const fixture = await createFixture();
		fixture.harness.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("finished");
			},
		]);
		const prompt = fixture.harness.session.prompt("keep the agent busy");
		await started.promise;

		writeFileSync(fixture.settingsPath, '{"theme":"light"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toContain("Config changed; reloading when idle");

		release.resolve();
		await prompt;
		expect(fixture.reload).toHaveBeenCalledTimes(1);
	});

	it("suppresses a SettingsManager self-write", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const writer = SettingsManager.create(fixture.harness.tempDir, fixture.agentDir, { projectTrusted: true });
		writer.setTheme("light");
		await writer.flush();

		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
	});

	it("suppresses an external routine-only settings change", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ settingsContent: '{"theme":"dark","defaultModel":"m1"}\n' });

		// Another process changed only the default model (e.g. /model in a second session).
		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultModel":"m2"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toEqual([]);

		// Another process changed only the default thinking level.
		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultModel":"m2","defaultThinkingLevel":"high"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toEqual([]);
	});

	it("does not show the deferred notice for a routine-only change while busy", async () => {
		vi.useFakeTimers();
		const started = createDeferred();
		const release = createDeferred();
		const fixture = await createFixture();
		fixture.harness.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("finished");
			},
		]);
		const prompt = fixture.harness.session.prompt("keep the agent busy");
		await started.promise;

		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultModel":"m2"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.notifications).toEqual([]);

		release.resolve();
		await prompt;
		expect(fixture.reload).not.toHaveBeenCalled();
	});

	it("reloads an external settings change that touches non-routine keys", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ settingsContent: '{"theme":"dark","defaultModel":"m1"}\n' });

		// Routine write first: suppressed, and must not poison the diff base.
		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultModel":"m2"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		// Mixed routine + structural change: reloads.
		writeFileSync(fixture.settingsPath, '{"theme":"light","defaultModel":"m3"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).toHaveBeenCalledTimes(1);
	});

	it("suppresses consecutive routine writes and falls through on unparseable content", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ settingsContent: '{"theme":"dark"}\n' });

		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultProvider":"p1"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultProvider":"p1","defaultThinkingLevel":"low"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		// Unparseable content is not suppressed: it reaches the validator and is rejected as before.
		writeFileSync(fixture.settingsPath, "{nope");
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications.some((message) => message.includes("Config change rejected"))).toBe(true);
	});

	it("suppresses a routine external write when another registration watches the same settings file", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ settingsContent: '{"theme":"dark","defaultModel":"m1"}\n' });
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "external-settings",
			displayName: "External settings watcher",
			targets: [{ path: fixture.settingsPath, kind: "file" }],
		});

		writeFileSync(fixture.settingsPath, '{"theme":"dark","defaultModel":"m2"}\n');
		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toEqual([]);
	});

	it("suppresses a self-write when another registration watches the same settings file", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "external-settings",
			displayName: "External settings watcher",
			targets: [{ path: fixture.settingsPath, kind: "file" }],
		});
		const writer = SettingsManager.create(fixture.harness.tempDir, fixture.agentDir, { projectTrusted: true });
		writer.setTheme("light");
		await writer.flush();

		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications).toEqual([]);
	});

	it("rejects a registered target whose validator fails", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const externalDir = join(fixture.harness.tempDir, "external");
		mkdirSync(externalDir);
		const externalPath = join(externalDir, "omo.json");
		writeFileSync(externalPath, "before");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "external",
			displayName: "External config",
			targets: [{ path: externalDir, kind: "dir" }],
			validate: () => ({ ok: false, errors: ["invalid external config"] }),
		});

		writeFileSync(externalPath, "after");
		await settleChange(fixture, externalDir, "omo.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications.some((message) => message.includes("invalid external config"))).toBe(true);
		expect(rejected).toContainEqual({
			registrationId: "external",
			paths: [externalPath],
			errors: ["invalid external config"],
		});
	});

	it("watches a missing builtin prompts directory through its parent and arms the real watcher on creation", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-missing-prompts-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const watches = createWatchProbe();
		const error = vi.fn();
		const logger: ConfigReloadLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error,
		};
		const extension = createManualExtension(createEventBus());
		const reload = vi.fn(async () => {});
		const subscribe: ConfigReloadExtensionOptions["subscribe"] = (path, listener, options) => {
			if (!existsSync(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
			const watch = watches.subscribe;
			if (!watch) throw new Error("watch probe is not initialized");
			return watch(path, listener, options);
		};
		configReloadExtension(extension.api, { agentDir, subscribe, logger });
		const context = fakeContext({ cwd: agentDir, requestReload: reload });

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			context,
		);
		expect(error).not.toHaveBeenCalled();
		expect(watches.activeListenerCount(join(agentDir, "prompts"))).toBe(0);

		const promptsDirectory = join(agentDir, "prompts");
		mkdirSync(promptsDirectory);
		watches.emit(agentDir, "prompts");
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(reload).toHaveBeenCalledTimes(1);
		expect(watches.activeListenerCount(promptsDirectory)).toBe(1);
	});

	it("keeps the existing builtin prompts directory change flow unchanged", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-existing-prompts-"));
		agentDirs.push(agentDir);
		const promptsDirectory = join(agentDir, "prompts");
		mkdirSync(promptsDirectory);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const watches = createWatchProbe();
		const reload = vi.fn(async () => {});
		const extension = createManualExtension(createEventBus());
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, requestReload: reload }),
		);
		expect(watches.activeListenerCount(promptsDirectory)).toBe(1);

		writeFileSync(join(promptsDirectory, "existing.md"), "prompt");
		watches.emit(promptsDirectory, "existing.md");
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("detects an external literal-filtered dot directory when it is created", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const ancestorDir = join(fixture.harness.tempDir, "ancestor");
		mkdirSync(ancestorDir);
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-ancestor",
			displayName: ".omo ancestor",
			targets: [{ path: ancestorDir, kind: "dir", filterGlobs: [".omo"] }],
		});
		const omoDir = join(ancestorDir, ".omo");
		mkdirSync(omoDir);

		await settleChange(fixture, ancestorDir, ".omo");

		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.some((message) => message.includes(omoDir))).toBe(true);
	});

	it("rejects syntactically invalid settings before reload and logs the rejection", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const runningSettings = SettingsManager.create(fixture.harness.tempDir, fixture.agentDir, {
			projectTrusted: true,
		});
		expect(runningSettings.getThemeSetting()).toBe("dark");

		writeFileSync(fixture.settingsPath, "{ invalid");
		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(runningSettings.getThemeSetting()).toBe("dark");
		expect(fixture.notifications.some((message) => message.startsWith("Config change rejected:"))).toBe(true);
		expect(readFileSync(join(fixture.agentDir, "logs", "config-reload.log"), "utf-8")).toContain(
			'"event":"validation_rejected"',
		);
	});

	it("rejects a models.json schema error before reload", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		writeFileSync(join(fixture.agentDir, "models.json"), '{"providers":"not-an-object"}\n');

		await settleChange(fixture, fixture.agentDir, "models.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications.some((message) => message.includes("Invalid models.json schema"))).toBe(true);
	});

	it("rejects malformed keybindings roots and values before reload", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const keybindingsPath = join(fixture.agentDir, "keybindings.json");
		writeFileSync(keybindingsPath, "[]\n");
		await settleChange(fixture, fixture.agentDir, "keybindings.json");
		writeFileSync(keybindingsPath, '{"submit":42}\n');
		await settleChange(fixture, fixture.agentDir, "keybindings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications.filter((message) => message.startsWith("Config change rejected:")).length).toBe(2);
	});

	for (const [label, content] of [
		["null", "null"],
		["string", '"x"'],
		["number", "5"],
		["array", "[]"],
	] as const) {
		it(`rejects a ${label} settings.json root before reload`, async () => {
			vi.useFakeTimers();
			const fixture = await createFixture();
			writeFileSync(fixture.settingsPath, content);

			await settleChange(fixture, fixture.agentDir, "settings.json");

			expect(fixture.reload).not.toHaveBeenCalled();
			expect(fixture.notifications.some((message) => message.startsWith("Config change rejected:"))).toBe(true);
		});
	}

	it("closes watchers and event-bus listeners on shutdown before a replacement factory runs", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-cleanup-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const first = createManualExtension(bus);
		configReloadExtension(first.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		const firstContext = fakeContext({ cwd: agentDir });
		await invoke(first.handlers, "session_start", { type: "session_start", reason: "startup" }, firstContext);
		expect(watches.activeListenerCount(agentDir)).toBeGreaterThan(0);

		await invoke(
			first.handlers,
			"session_shutdown",
			{ type: "session_shutdown", reason: "reload" } satisfies SessionShutdownEvent,
			firstContext,
		);
		// Teardown is deferred, so the shutdown watcher may still be attached; the
		// contract is that the closed extension no longer registers new watchers.
		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "old-listener",
			displayName: "Old listener",
			targets: [{ path: join(agentDir, "old"), kind: "dir" }],
		});
		expect(watches.activeListenerCount(join(agentDir, "old"))).toBe(0);

		const second = createManualExtension(bus);
		configReloadExtension(second.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			second.handlers,
			"session_start",
			{ type: "session_start", reason: "reload" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const externalDir = join(agentDir, "external");
		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "replacement",
			displayName: "Replacement listener",
			targets: [{ path: externalDir, kind: "dir" }],
		});

		expect(watches.activeListenerCount(externalDir)).toBe(1);
	});

	it("does not rebuild recursively when ready re-emits the identical registration", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-idempotent-registration-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		const registration = {
			id: "omo",
			displayName: ".omo config",
			targets: [{ path: join(agentDir, "omo"), kind: "dir" as const }],
		};
		bus.on(CONFIG_WATCH_READY, () => bus.emit(CONFIG_WATCH_REGISTER, registration));
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);

		expect(watches.subscribeCalls.filter((path) => path === join(agentDir, "omo"))).toHaveLength(1);
	});

	it("rejects a synchronous identical re-registration once without recursing", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-rejection-loop-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const restrictedDir = join(agentDir, "sessions");
		const createRegistration = () => ({
			id: "omo",
			displayName: ".omo config",
			targets: [{ path: restrictedDir, kind: "dir" as const }],
		});
		const rejected: unknown[] = [];
		bus.on(CONFIG_WATCH_REJECTED, (payload) => {
			rejected.push(payload);
			bus.emit(CONFIG_WATCH_REGISTER, createRegistration());
		});

		bus.emit(CONFIG_WATCH_REGISTER, createRegistration());

		expect(rejected).toHaveLength(1);
		expect(rejected[0]).toEqual({
			registrationId: "omo",
			paths: [],
			errors: ["Configuration watch target is restricted"],
		});
		expect(watches.subscribeCalls).not.toContain(restrictedDir);
		expect(watches.activeListenerCount(restrictedDir)).toBe(0);
	});

	it("accepts a filtered ancestor watch whose anchored filters stay outside protected paths", async () => {
		const fixture = await createFixture();
		const ancestorDir = resolve(fixture.agentDir, "..");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-ancestor",
			displayName: "Ancestor .omo config",
			targets: [{ path: ancestorDir, kind: "dir" as const, filterGlobs: ["/omo.jsonc", "/omo.json"] }],
		});

		expect(rejected).toHaveLength(0);
		expect(fixture.watches.activeListenerCount(ancestorDir)).toBe(1);
	});

	it("rejects an ancestor watch with an unanchored filter", async () => {
		const fixture = await createFixture();
		const ancestorDir = join(fixture.agentDir, "..");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-ancestor-unanchored",
			displayName: "Ancestor .omo config",
			targets: [{ path: ancestorDir, kind: "dir" as const, filterGlobs: ["omo.jsonc"] }],
		});

		expect(rejected).toHaveLength(1);
		expect(fixture.watches.activeListenerCount(ancestorDir)).toBe(0);
	});

	it("rejects an ancestor watch whose anchored filter enters a protected path", async () => {
		const fixture = await createFixture();
		const ancestorDir = join(fixture.agentDir, "..");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-ancestor-auth",
			displayName: "Ancestor .omo config",
			targets: [
				{
					path: ancestorDir,
					kind: "dir" as const,
					filterGlobs: [`/${basename(fixture.agentDir)}/auth.json`],
				},
			],
		});

		expect(rejected).toHaveLength(1);
	});

	it("rejects an ancestor watch whose anchored filter names a protected directory", async () => {
		const fixture = await createFixture();
		const ancestorDir = join(fixture.agentDir, "..");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-ancestor-agent",
			displayName: "Ancestor .omo config",
			targets: [{ path: ancestorDir, kind: "dir" as const, filterGlobs: [`/${basename(fixture.agentDir)}`] }],
		});

		expect(rejected).toHaveLength(1);
	});

	it("rejects a target inside a protected path even with anchored filters", async () => {
		const fixture = await createFixture();
		const restrictedDir = join(fixture.agentDir, "sessions", "foo");
		const rejected: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-inside-sessions",
			displayName: "Nested .omo config",
			targets: [{ path: restrictedDir, kind: "dir" as const, filterGlobs: ["/omo.json"] }],
		});

		expect(rejected).toHaveLength(1);
	});

	it("accepts an agent-dir watch whose filters are all root-anchored and non-protected", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-filtered-agent-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		writeJson(join(agentDir, "auth.json"), { token: "secret" });
		mkdirSync(join(agentDir, "sessions"), { recursive: true });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const rejected: unknown[] = [];
		bus.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "omo",
			displayName: ".omo config",
			targets: [{ path: agentDir, kind: "dir" as const, filterGlobs: ["/omo.jsonc", "/omo.json"] }],
		});

		expect(rejected).toHaveLength(0);
	});

	it("still rejects unfiltered, unanchored, and protected agent-dir watches", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-filtered-reject-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const rejected: unknown[] = [];
		bus.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));

		const cases: Array<{ id: string; filterGlobs?: string[] }> = [
			{ id: "unfiltered" }, // no filterGlobs at all
			{ id: "unanchored", filterGlobs: ["omo.json"] }, // matches at any depth
			{ id: "protected-auth", filterGlobs: ["/auth.json"] },
			{ id: "protected-sessions", filterGlobs: ["/sessions"] },
			{ id: "mixed", filterGlobs: ["/omo.jsonc", "/auth.json"] }, // one protected member
		];
		for (const c of cases) {
			bus.emit(CONFIG_WATCH_REGISTER, {
				id: c.id,
				displayName: c.id,
				targets: [
					{ path: agentDir, kind: "dir" as const, ...(c.filterGlobs ? { filterGlobs: c.filterGlobs } : {}) },
				],
			});
		}

		expect(rejected).toHaveLength(cases.length);
	});

	it("processes a re-registration with a changed target after a rejection", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-rejection-repair-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const rejected: unknown[] = [];
		bus.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));
		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "omo",
			displayName: ".omo config",
			targets: [{ path: join(agentDir, "sessions"), kind: "dir" }],
		});
		expect(rejected).toHaveLength(1);

		const repairedDir = join(agentDir, "omo-config");
		mkdirSync(repairedDir);
		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "omo",
			displayName: ".omo config",
			targets: [{ path: repairedDir, kind: "dir" }],
		});

		expect(rejected).toHaveLength(1);
		expect(watches.activeListenerCount(repairedDir)).toBe(1);
	});

	it("buffers factory-time registrations until session_start", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-buffer-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const externalDir = join(agentDir, "external");
		mkdirSync(externalDir);
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		bus.emit(CONFIG_WATCH_REGISTER, {
			id: "buffered",
			displayName: "Buffered registration",
			targets: [{ path: externalDir, kind: "dir" }],
		});
		expect(watches.activeListenerCount(externalDir)).toBe(0);

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		expect(watches.activeListenerCount(externalDir)).toBe(1);
	});

	it.each(["print", "json"] as const)("does not start watchers in short-lived %s mode", async (mode) => {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-short-lived-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const watches = createWatchProbe();
		const extension = createManualExtension(createEventBus());
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, mode }),
		);

		expect(watches.subscribeCalls).toEqual([]);
	});

	it("emits changed without throwing when the host has no requestReload action", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ withReload: false });
		const changed: unknown[] = [];
		fixture.events.on(CONFIG_WATCH_CHANGED, (payload) => changed.push(payload));
		writeJson(fixture.settingsPath, { theme: "light" });

		await settleChange(fixture, fixture.agentDir, "settings.json");

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(changed).toContainEqual({
			registrationId: "builtin",
			paths: [fixture.settingsPath],
			deferred: true,
		});
	});

	it("logs unavailable requestReload once while continuing to emit changed events", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-no-reload-"));
		agentDirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeJson(settingsPath, { theme: "dark" });
		const watches = createWatchProbe();
		const info = vi.fn();
		const logger: ConfigReloadLogger = {
			debug: vi.fn(),
			info,
			warn: vi.fn(),
			error: vi.fn(),
		};
		const bus = createEventBus();
		const changed: unknown[] = [];
		bus.on(CONFIG_WATCH_CHANGED, (payload) => changed.push(payload));
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);

		writeJson(settingsPath, { theme: "light" });
		watches.emit(agentDir, "settings.json");
		await vi.advanceTimersByTimeAsync(200);
		writeJson(settingsPath, { theme: "dark" });
		watches.emit(agentDir, "settings.json");
		await vi.advanceTimersByTimeAsync(200);

		expect(changed).toHaveLength(2);
		expect(info.mock.calls.filter(([event]) => event === "reload_requested")).toEqual([
			["reload_requested", { reason: "requestReload unavailable", paths: [] }],
		]);
	});

	it("does not construct project watchers when the session is untrusted", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-untrusted-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "senpi-config-reload-untrusted-cwd-"));
		agentDirs.push(agentDir, cwd);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const projectDir = join(cwd, ".senpi");
		mkdirSync(projectDir);
		writeJson(join(projectDir, "settings.json"), { configReload: { enabled: false } });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const extension = createManualExtension(bus);
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		const context = fakeContext({ cwd });
		context.isProjectTrusted = () => false;

		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			context,
		);

		expect(watches.subscribeCalls).not.toContain(projectDir);
	});

	it("starts no watchers when configReload is disabled", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture({ settingsContent: '{"configReload":{"enabled":false}}\n' });

		expect(fixture.watches.subscribeCalls).toEqual([]);
	});

	it("falls back to default watching when configReload fields are malformed", async () => {
		vi.useFakeTimers();
		const malformedConfigReload = '{"configReload":{"enabled":"yes","debounceMs":"fast","watch":"all"}}\n';
		const fixture = await createFixture({ settingsContent: malformedConfigReload });
		expect(fixture.watches.subscribeCalls).toContain(fixture.agentDir);

		writeFileSync(
			fixture.settingsPath,
			'{"theme":"light","configReload":{"enabled":"yes","debounceMs":"fast","watch":"all"}}\n',
		);
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).toHaveBeenCalledTimes(1);
	});

	it("excludes settings-declared skill paths when skills watching is disabled", async () => {
		vi.useFakeTimers();
		const skillDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-skill-"));
		agentDirs.push(skillDir);
		const fixture = await createFixture({
			settingsContent: JSON.stringify({
				skills: [skillDir],
				configReload: { watch: { skills: false } },
			}),
		});

		expect(fixture.watches.subscribeCalls).not.toContain(skillDir);
	});

	it("rechecks a deferred reload after real harness compaction clears its controller", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-compaction-"));
		agentDirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeJson(settingsPath, { theme: "dark" });
		const watches = createWatchProbe();
		const compactEvent = createDeferred();
		const reload = vi.fn(async () => {});
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => configReloadExtension(pi, { agentDir, subscribe: watches.subscribe }),
				(pi: ExtensionAPI) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "compaction summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
					pi.on("session_compact", async () => {
						watches.emit(agentDir, "settings.json");
						await vi.advanceTimersByTimeAsync(200);
						compactEvent.resolve();
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			commandContextActions: commandActions(reload),
			mode: "tui",
			uiContext: ui(() => {}),
		});
		harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to compact" }],
			timestamp: now - 1000,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("assistant response to compact", { timestamp: now - 500 }),
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to keep" }],
			timestamp: now,
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		writeJson(settingsPath, { theme: "light" });

		const compaction = harness.session.compact();
		await compactEvent.promise;
		expect(harness.session.isCompacting).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);
		await compaction;
		expect(harness.session.isCompacting).toBe(false);

		await vi.advanceTimersByTimeAsync(250);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("keeps pending work when requestReload resolves without session_shutdown", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		writeJson(fixture.settingsPath, { theme: "light" });
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).toHaveBeenCalledTimes(1);

		await fixture.harness.getExtensionRunner().emit({ type: "agent_settled" });
		expect(fixture.reload).toHaveBeenCalledTimes(2);
	});

	it("defers a vetoed hot-reload silently instead of renotifying every idle edge", async () => {
		vi.useFakeTimers();
		const veto: VetoState = { active: true, reason: "5 subagent(s) still running: pr449, pr450" };
		const fixture = await createFixture({ extraFactories: [vetoExtensionFactory(veto)] });

		writeJson(fixture.settingsPath, { theme: "light" });
		await settleChange(fixture, fixture.agentDir, "settings.json");
		await fixture.harness.getExtensionRunner().emit({ type: "agent_settled" });
		await fixture.harness.getExtensionRunner().emit({ type: "agent_settled" });

		expect(fixture.reload).not.toHaveBeenCalled();
		expect(fixture.notifications.filter((message) => message.startsWith("Hot-reloading:"))).toEqual([]);
		const deferred = fixture.notifications.filter((message) => message.startsWith("Hot-reload deferred:"));
		expect(deferred).toHaveLength(1);
		expect(deferred[0]).toContain(veto.reason);
	});

	it("applies a deferred reload on the next idle edge once the veto clears", async () => {
		vi.useFakeTimers();
		const veto: VetoState = { active: true, reason: "1 subagent(s) still running: worker" };
		const fixture = await createFixture({ extraFactories: [vetoExtensionFactory(veto)] });

		writeJson(fixture.settingsPath, { theme: "light" });
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		veto.active = false;
		await fixture.harness.getExtensionRunner().emit({ type: "agent_settled" });

		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.filter((message) => message.startsWith("Hot-reloading:"))).toHaveLength(1);
	});

	it("retries a vetoed reload on the recheck clock without further agent activity", async () => {
		vi.useFakeTimers();
		const veto: VetoState = { active: true, reason: "2 subagent(s) still running: a, b" };
		const fixture = await createFixture({ extraFactories: [vetoExtensionFactory(veto)] });

		writeJson(fixture.settingsPath, { theme: "light" });
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1000);
		expect(fixture.reload).not.toHaveBeenCalled();

		veto.active = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.filter((message) => message.startsWith("Hot-reload deferred:"))).toHaveLength(1);
		expect(fixture.notifications.filter((message) => message.startsWith("Hot-reloading:"))).toHaveLength(1);
	});

	it("drops the veto recheck when the session shuts down", async () => {
		vi.useFakeTimers();
		const veto: VetoState = { active: true, reason: "1 subagent(s) still running: worker" };
		const fixture = await createFixture({ extraFactories: [vetoExtensionFactory(veto)] });

		writeJson(fixture.settingsPath, { theme: "light" });
		await settleChange(fixture, fixture.agentDir, "settings.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		await fixture.harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
		veto.active = false;
		await vi.advanceTimersByTimeAsync(5000);
		expect(fixture.reload).not.toHaveBeenCalled();
	});

	it("starts late registrations immediately and replaces duplicate ids", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const firstDir = join(fixture.harness.tempDir, "first");
		const secondDir = join(fixture.harness.tempDir, "second");
		mkdirSync(firstDir);
		mkdirSync(secondDir);
		const firstPath = join(firstDir, "config.json");
		const secondPath = join(secondDir, "config.json");
		writeFileSync(firstPath, "one");
		writeFileSync(secondPath, "one");
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "dynamic",
			displayName: "First",
			targets: [{ path: firstDir, kind: "dir" }],
		});
		expect(fixture.watches.activeListenerCount(firstDir)).toBe(1);
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "dynamic",
			displayName: "Second",
			targets: [{ path: secondDir, kind: "dir" }],
		});
		expect(fixture.watches.activeListenerCount(secondDir)).toBe(1);

		// The replaced registration's watcher detaches on a deferred teardown, so it
		// may still be attached here; what matters is that it is inert. A change under
		// the old directory must not reload, and the new one must reload exactly once.
		writeFileSync(firstPath, "stale");
		await settleChange(fixture, firstDir, "config.json");
		expect(fixture.reload).not.toHaveBeenCalled();

		writeFileSync(secondPath, "two");
		await settleChange(fixture, secondDir, "config.json");
		expect(fixture.reload).toHaveBeenCalledTimes(1);
	});

	it("reloads once more for a hash changed during the reload window", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-handoff-"));
		agentDirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeJson(settingsPath, { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const reloaded: unknown[] = [];
		bus.on(CONFIG_WATCH_RELOADED, (payload) => reloaded.push(payload));
		const first = createManualExtension(bus);
		let firstContext: ExtensionContext | undefined;
		let second: ManualExtension | undefined;
		const secondReload = vi.fn(async () => {});
		const firstReload = vi.fn(async () => {
			if (!firstContext) throw new Error("Missing first context");
			await invoke(
				first.handlers,
				"session_shutdown",
				{ type: "session_shutdown", reason: "reload" } satisfies SessionShutdownEvent,
				firstContext,
			);
			writeJson(settingsPath, { theme: "during-reload" });
			second = createManualExtension(bus);
			configReloadExtension(second.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
			await invoke(
				second.handlers,
				"session_start",
				{ type: "session_start", reason: "reload" } satisfies SessionStartEvent,
				fakeContext({ cwd: agentDir, requestReload: secondReload }),
			);
		});
		configReloadExtension(first.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		firstContext = fakeContext({ cwd: agentDir, requestReload: firstReload });
		await invoke(
			first.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			firstContext,
		);
		writeJson(settingsPath, { theme: "first-change" });
		watches.emit(agentDir, "settings.json");
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(firstReload).toHaveBeenCalledTimes(1);
		expect(second).toBeDefined();
		expect(secondReload).toHaveBeenCalledTimes(1);
		expect(reloaded).toContainEqual({ registrationId: "builtin", paths: [settingsPath] });
	});

	it("suppresses a routine settings change discovered during reload handoff", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-routine-handoff-"));
		agentDirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeJson(settingsPath, { theme: "dark", defaultModel: "m1" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const first = createManualExtension(bus);
		let firstContext: ExtensionContext | undefined;
		let second: ManualExtension | undefined;
		const secondReload = vi.fn(async () => {});
		const firstReload = vi.fn(async () => {
			if (!firstContext) throw new Error("Missing first context");
			await invoke(
				first.handlers,
				"session_shutdown",
				{ type: "session_shutdown", reason: "reload" } satisfies SessionShutdownEvent,
				firstContext,
			);
			writeJson(settingsPath, { theme: "light", defaultModel: "m2" });
			second = createManualExtension(bus);
			configReloadExtension(second.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
			await invoke(
				second.handlers,
				"session_start",
				{ type: "session_start", reason: "reload" } satisfies SessionStartEvent,
				fakeContext({ cwd: agentDir, requestReload: secondReload }),
			);
		});
		configReloadExtension(first.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		firstContext = fakeContext({ cwd: agentDir, requestReload: firstReload });
		await invoke(
			first.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			firstContext,
		);
		writeJson(settingsPath, { theme: "light", defaultModel: "m1" });
		watches.emit(agentDir, "settings.json");
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(firstReload).toHaveBeenCalledTimes(1);
		expect(second).toBeDefined();
		expect(secondReload).not.toHaveBeenCalled();
	});

	it("clears the reload handoff when the successor omits config-reload", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-orphan-handoff-"));
		agentDirs.push(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeJson(settingsPath, { theme: "dark", httpProxy: "http://user:secret@example.invalid" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const reloaded: unknown[] = [];
		bus.on(CONFIG_WATCH_RELOADED, (payload) => reloaded.push(payload));
		const first = createManualExtension(bus);
		let firstContext: ExtensionContext | undefined;
		const firstReload = vi.fn(async () => {
			if (!firstContext) throw new Error("Missing first context");
			await invoke(
				first.handlers,
				"session_shutdown",
				{ type: "session_shutdown", reason: "reload" } satisfies SessionShutdownEvent,
				firstContext,
			);
			// Successor intentionally omits config-reload (it was disabled in settings).
		});
		configReloadExtension(first.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		firstContext = fakeContext({ cwd: agentDir, requestReload: firstReload });
		await invoke(
			first.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			firstContext,
		);
		writeJson(settingsPath, {
			theme: "light",
			httpProxy: "http://user:secret@example.invalid",
			disabledBuiltinExtensions: ["config-reload"],
		});
		watches.emit(agentDir, "settings.json");
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(firstReload).toHaveBeenCalledTimes(1);
		expect(reloaded).toHaveLength(0);

		// A later reload re-enables config-reload. It must not consume a stale handoff.
		const later = createManualExtension(bus);
		configReloadExtension(later.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			later.handlers,
			"session_start",
			{ type: "session_start", reason: "reload" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, requestReload: async () => {} }),
		);

		expect(reloaded).toHaveLength(0);
	});

	it("rejects credential and protected registration targets without filesystem or hash access", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-credential-"));
		agentDirs.push(agentDir);
		writeJson(join(agentDir, "settings.json"), { theme: "dark" });
		const bus = createEventBus();
		const watches = createWatchProbe();
		const watchSubscribe = vi.fn(watches.subscribe);
		const hashFile = vi.fn((path: string) => createHash("sha256").update(readFileSync(path)).digest("hex"));
		const warn = vi.fn();
		const logger: ConfigReloadLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn,
			error: vi.fn(),
		};
		const guarded = createManualExtension(bus);
		configReloadExtension(guarded.api, {
			agentDir,
			subscribe: watchSubscribe,
			hashFile,
			logger,
		});
		await invoke(
			guarded.handlers,
			"session_start",
			{ type: "session_start", reason: "reload" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir }),
		);
		const rejected: unknown[] = [];
		bus.on(CONFIG_WATCH_REJECTED, (payload) => rejected.push(payload));
		const subscriptionsBefore = watchSubscribe.mock.calls.length;
		const hashesBefore = hashFile.mock.calls.length;

		for (const [id, path] of [
			["auth-file", join(agentDir, "auth.json")],
			["auth-container", agentDir],
			["sessions", join(agentDir, "sessions", "one.jsonl")],
			["logs", join(agentDir, "logs", "config-reload.log")],
		] as const) {
			bus.emit(CONFIG_WATCH_REGISTER, {
				id,
				displayName: id,
				targets: [{ path, kind: "file" }],
			});
		}

		expect(watchSubscribe).toHaveBeenCalledTimes(subscriptionsBefore);
		expect(hashFile).toHaveBeenCalledTimes(hashesBefore);
		expect(rejected).toHaveLength(4);
		expect(warn).toHaveBeenCalledTimes(4);
		expect(warn).toHaveBeenCalledWith("registration_rejected", {
			registrationId: "auth-file",
			errorCount: 1,
		});
		expect(
			rejected.every((payload) => {
				if (!payload || typeof payload !== "object" || !("errors" in payload)) return false;
				return Array.isArray(payload.errors) && payload.errors.includes("Configuration watch target is restricted");
			}),
		).toBe(true);
	});

	// senpi#6344: the first in-memory park creates goal state beneath a previously missing extensions directory.
	it.each([false, true])("ignores extension runtime state when its directory initially exists: %s", async (exists) => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-ext-state-"));
		agentDirs.push(agentDir);
		writeFileSync(join(agentDir, "settings.json"), '{"theme":"dark"}\n', "utf-8");
		const extensionsDir = join(agentDir, "extensions");
		if (exists) mkdirSync(extensionsDir, { recursive: true });
		const goalStateDir = join(extensionsDir, "goal", "no-session", "2fca6eb7d09fc68d11abc56e");
		const goalStatePath = join(goalStateDir, "019fa192-1633-7803-9770-f2c76bd91ca3.json");

		const watches = createWatchProbe();
		const reload = vi.fn(async () => {});
		const extension = createManualExtension(createEventBus());
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, requestReload: reload }),
		);

		mkdirSync(goalStateDir, { recursive: true });
		writeFileSync(goalStatePath, '{"status":"active"}\n', "utf-8");
		if (!exists) watches.emit(agentDir, "extensions");
		watches.emit(
			extensionsDir,
			join("goal", "no-session", "2fca6eb7d09fc68d11abc56e", "019fa192-1633-7803-9770-f2c76bd91ca3.json"),
		);
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(reload).toHaveBeenCalledTimes(0);
		expect(watches.activeListenerCount(extensionsDir)).toBe(1);

		writeFileSync(join(extensionsDir, "diff.js"), "export default () => {};\n", "utf-8");
		watches.emit(extensionsDir, "diff.js");
		await vi.advanceTimersByTimeAsync(200);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it.each(["diff.js", "diff.mjs", "diff.mts"])("reloads once when the extension entry %s changes", async (name) => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-ext-entry-"));
		agentDirs.push(agentDir);
		writeFileSync(join(agentDir, "settings.json"), '{"theme":"dark"}\n', "utf-8");
		const extensionsDir = join(agentDir, "extensions");
		mkdirSync(extensionsDir, { recursive: true });
		const entryPath = join(extensionsDir, name);
		writeFileSync(entryPath, "export default () => {};\n", "utf-8");

		const watches = createWatchProbe();
		const reload = vi.fn(async () => {});
		const extension = createManualExtension(createEventBus());
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, requestReload: reload }),
		);

		writeFileSync(entryPath, "export default () => { /* changed */ };\n", "utf-8");
		watches.emit(extensionsDir, name);
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("detects an anchored external dot directory when it is created", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const ancestorDir = join(fixture.harness.tempDir, "anchored-ancestor");
		mkdirSync(ancestorDir);
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-anchored",
			displayName: ".omo anchored",
			targets: [{ path: ancestorDir, kind: "dir", filterGlobs: ["/.omo"] }],
		});
		const omoDir = join(ancestorDir, ".omo");
		mkdirSync(omoDir);

		await settleChange(fixture, ancestorDir, ".omo");

		expect(fixture.reload).toHaveBeenCalledTimes(1);
		expect(fixture.notifications.some((message) => message.includes(omoDir))).toBe(true);
	});

	it("ignores unrelated nested dot directories under an anchored external target", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		const ancestorDir = join(fixture.harness.tempDir, "anchored-scope");
		const unrelatedDir = join(ancestorDir, "other-repo", "worktrees", "scratch");
		mkdirSync(unrelatedDir, { recursive: true });
		fixture.events.emit(CONFIG_WATCH_REGISTER, {
			id: "omo-anchored-scope",
			displayName: ".omo anchored scope",
			targets: [{ path: ancestorDir, kind: "dir", filterGlobs: ["/.omo"] }],
		});
		fixture.reload.mockClear();

		mkdirSync(join(unrelatedDir, ".omo"));
		await settleChange(fixture, ancestorDir, join("other-repo", "worktrees", "scratch", ".omo"));

		expect(fixture.reload).not.toHaveBeenCalled();
	});

	it("reloads when a manifest-declared nested extension entry changes", async () => {
		vi.useFakeTimers();
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-config-reload-manifest-entry-"));
		agentDirs.push(agentDir);
		writeFileSync(join(agentDir, "settings.json"), '{"theme":"dark"}\n', "utf-8");
		const packageDir = join(agentDir, "extensions", "my-ext");
		const distDir = join(packageDir, "dist");
		mkdirSync(distDir, { recursive: true });
		writeFileSync(
			join(packageDir, "package.json"),
			`${JSON.stringify({ name: "my-ext", pi: { extensions: ["dist/index.js"] } })}\n`,
			"utf-8",
		);
		const entryPath = join(distDir, "index.js");
		writeFileSync(entryPath, "export default () => {};\n", "utf-8");

		const watches = createWatchProbe();
		const reload = vi.fn(async () => {});
		const extension = createManualExtension(createEventBus());
		configReloadExtension(extension.api, { agentDir, subscribe: watches.subscribe, logger: silentLogger() });
		await invoke(
			extension.handlers,
			"session_start",
			{ type: "session_start", reason: "startup" } satisfies SessionStartEvent,
			fakeContext({ cwd: agentDir, requestReload: reload }),
		);

		writeFileSync(entryPath, "export default () => { /* changed */ };\n", "utf-8");
		watches.emit(join(agentDir, "extensions"), join("my-ext", "dist", "index.js"));
		await vi.advanceTimersByTimeAsync(200);
		await Promise.resolve();
		await Promise.resolve();

		expect(reload).toHaveBeenCalledTimes(1);
	});
});

class DarwinWorkerProbe extends EventEmitter {
	readonly postMessage = vi.fn();
	readonly terminate = vi.fn(async () => 0);
}

describe("macOS recursive watch offload", () => {
	it("routes darwin recursive watches through the worker and terminates it when the last one unsubscribes", () => {
		// Given: a darwin event source with an injected fake recursive worker
		const worker = new DarwinWorkerProbe();
		const createRecursiveWorker = vi.fn(() => worker);
		const onError = vi.fn();
		const listener = vi.fn<WatchEventListener>();
		const source = createFsWatchEventSource(onError, { platform: "darwin", createRecursiveWorker });

		// When: two recursive watches are registered and one emits an event
		const unsubscribeFirst = source("/Users/dev/large-workspace", listener, { recursive: true });
		const unsubscribeSecond = source("/Users/dev/another-config-root", vi.fn(), { recursive: true });
		worker.emit("message", { kind: "event", id: 1, eventType: "change", filename: ".omo/omo.json" });

		// Then: setup went to the worker, events route back, and teardown waits for the last subscription
		expect(createRecursiveWorker).toHaveBeenCalledTimes(1);
		expect(worker.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "watch",
				id: 1,
				path: "/Users/dev/large-workspace",
				recursive: true,
			}),
		);
		expect(worker.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "watch",
				id: 2,
				path: "/Users/dev/another-config-root",
				recursive: true,
			}),
		);
		expect(listener).toHaveBeenCalledWith("change", ".omo/omo.json");
		expect(onError).not.toHaveBeenCalled();

		unsubscribeFirst();
		expect(worker.postMessage).toHaveBeenCalledWith({ kind: "unwatch", id: 1 });
		expect(worker.terminate).not.toHaveBeenCalled();

		unsubscribeSecond();
		expect(worker.terminate).toHaveBeenCalledTimes(1);
	});

	it("routes darwin non-recursive watches through the worker too", () => {
		// Given: a darwin event source with an injected fake worker. Non-recursive
		// FSEvents setup blocks the main thread for seconds under load (measured
		// 2.7-8.0s per watch-engine target), so it must be offloaded like recursive.
		const worker = new DarwinWorkerProbe();
		const createRecursiveWorker = vi.fn(() => worker);
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-darwin-nonrecursive-"));
		agentDirs.push(agentDir);
		const source = createFsWatchEventSource(vi.fn(), { platform: "darwin", createRecursiveWorker });

		// When: a non-recursive watch is registered
		const unsubscribe = source(agentDir, vi.fn(), { recursive: false });

		// Then: setup went to the worker with the non-recursive flag
		expect(worker.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "watch",
				id: 1,
				path: agentDir,
				recursive: false,
			}),
		);

		unsubscribe();
		expect(worker.terminate).toHaveBeenCalledTimes(1);
	});
});
