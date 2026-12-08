// senpi#8297 review: releasing or disposing a scope while a terminal spawn of that scope is still starting must not
// leave the spawned process running in the discarded manager. The spawn is held at its first await (the boot-instant
// read) through a gate, so the teardown always overlaps it, whatever the machine's speed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildScopeToolContext,
	createScopedBundles,
} from "../../src/core/extensions/builtin/terminal/extension-state.ts";
import type { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import type { TerminalEventSinks } from "../../src/core/extensions/builtin/terminal/session-bundle.ts";
import { TERMINAL_SETTINGS_DEFAULTS } from "../../src/core/extensions/builtin/terminal/settings.ts";
import { createPtyBashTool } from "../../src/core/extensions/builtin/terminal/tools/bash.ts";

const gate = vi.hoisted(() => {
	let armed: { reached: () => void; opened: Promise<void> } | undefined;
	return {
		arm(): { reached: Promise<void>; open: () => void } {
			let reached!: () => void;
			let open!: () => void;
			const reachedPromise = new Promise<void>((resolve) => {
				reached = resolve;
			});
			const opened = new Promise<void>((resolve) => {
				open = resolve;
			});
			armed = { reached, opened };
			return { reached: reachedPromise, open };
		},
		async pass(): Promise<void> {
			const held = armed;
			armed = undefined;
			if (held === undefined) return;
			held.reached();
			await held.opened;
		},
	};
});

vi.mock("../../src/core/extensions/builtin/terminal/process-identity.ts", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../src/core/extensions/builtin/terminal/process-identity.ts")>();
	return {
		...original,
		processBootAtMs: async (...args: Parameters<typeof original.processBootAtMs>) => {
			await gate.pass();
			return original.processBootAtMs(...args);
		},
	};
});

type ToolState = Parameters<typeof buildScopeToolContext>[0] & Parameters<typeof createScopedBundles>[0];

const savedForcePipe = process.env.SENPI_PTY_FORCE_PIPE;
let root: string;
let disposeOwner: (() => Promise<void>) | undefined;

beforeEach(async () => {
	process.env.SENPI_PTY_FORCE_PIPE = "1";
	root = await mkdtemp(join(tmpdir(), "senpi-scope-spawn-race-"));
});

afterEach(async () => {
	await disposeOwner?.();
	disposeOwner = undefined;
	await rm(root, { recursive: true, force: true });
	if (savedForcePipe === undefined) delete process.env.SENPI_PTY_FORCE_PIPE;
	else process.env.SENPI_PTY_FORCE_PIPE = savedForcePipe;
});

const silentSinks = (): TerminalEventSinks => ({
	onMonitorEvent: () => {},
	onMonitorEnded: () => {},
	onMonitorState: () => {},
	onBackgroundState: () => {},
	onBackgroundExit: () => {},
	onBackgroundAge: () => {},
});

function scopeA() {
	const state: ToolState = {
		settings: TERMINAL_SETTINGS_DEFAULTS,
		parked: false,
		ctx: undefined,
		shellPath: undefined,
		monitorNotifier: null,
		ensurePersistence: null,
	};
	const owner = createScopedBundles(state, silentSinks);
	disposeOwner = () => owner.dispose();
	const ctx = buildScopeToolContext(state, owner, { id: "A", root });
	return { owner, ctx, bash: createPtyBashTool(ctx) };
}

const live = (manager: TerminalManager) => manager.list().filter((entry) => !entry.runtime.exited);

async function spawnOverlapping(close: (owner: ReturnType<typeof scopeA>["owner"]) => Promise<void>) {
	const { owner, ctx, bash } = scopeA();
	const manager = ctx.manager;
	const held = gate.arm();
	const call = bash.execute("call-race", { command: "cat", run_in_background: true }, undefined);
	const settled = call.then(
		() => undefined,
		() => undefined,
	);
	await held.reached;
	const closed = close(owner);
	held.open();
	await closed;
	await settled;
	return { owner, manager };
}

describe("a scope teardown overlapping a terminal spawn (senpi#8297 review)", () => {
	it("releaseScope joins the spawn: nothing keeps running in the released scope's manager", async () => {
		const { owner, manager } = await spawnOverlapping((owner) => owner.releaseScope("A"));

		expect(owner.peek("A")).toBeUndefined();
		expect(live(manager)).toEqual([]);
	});

	it("dispose joins the spawn: nothing keeps running in a disposed owner's manager", async () => {
		const { manager } = await spawnOverlapping((owner) => owner.dispose());

		expect(live(manager)).toEqual([]);
	});
});
