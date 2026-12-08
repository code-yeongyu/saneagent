// senpi#8297 review: releasing or disposing a scope while a terminal spawn of that scope is still starting must not
// leave the spawned process running in the discarded manager. The spawn is held at its first await (the boot-instant
// read, injected through the manager's `readBootAtMs`) through a gate, so the teardown always overlaps it, whatever the
// machine's speed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildScopeToolContext,
	createScopedBundles,
} from "../../src/core/extensions/builtin/terminal/extension-state.ts";
import type { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import { processBootAtMs } from "../../src/core/extensions/builtin/terminal/process-identity.ts";
import type { TerminalEventSinks } from "../../src/core/extensions/builtin/terminal/session-bundle.ts";
import { TERMINAL_SETTINGS_DEFAULTS } from "../../src/core/extensions/builtin/terminal/settings.ts";
import { createPtyBashTool } from "../../src/core/extensions/builtin/terminal/tools/bash.ts";

/** A one-shot signal: `promise` settles when `fire` is called. */
function signal(): { readonly promise: Promise<void>; readonly fire: () => void } {
	let fire: () => void = () => {};
	const promise = new Promise<void>((resolve) => {
		fire = resolve;
	});
	return { promise, fire };
}

/** Holds the next boot-instant read until opened, and reports when a spawn reaches it. */
function bootGate() {
	const reached = signal();
	const opened = signal();
	let held = false;
	return {
		reached: reached.promise,
		open: opened.fire,
		async readBootAtMs(): Promise<number> {
			if (!held) {
				held = true;
				reached.fire();
				await opened.promise;
			}
			return processBootAtMs();
		},
	};
}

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

function scopeA(readBootAtMs: () => Promise<number>) {
	const state: ToolState = {
		settings: TERMINAL_SETTINGS_DEFAULTS,
		parked: false,
		ctx: undefined,
		shellPath: undefined,
		monitorNotifier: null,
		ensurePersistence: null,
	};
	const owner = createScopedBundles(state, silentSinks, { readBootAtMs });
	disposeOwner = () => owner.dispose();
	const ctx = buildScopeToolContext(state, owner, { id: "A", root });
	return { owner, ctx, bash: createPtyBashTool(ctx) };
}

const live = (manager: TerminalManager) => manager.list().filter((entry) => !entry.runtime.exited);

async function spawnOverlapping(close: (owner: ReturnType<typeof scopeA>["owner"]) => Promise<void>) {
	const held = bootGate();
	const { owner, ctx, bash } = scopeA(() => held.readBootAtMs());
	const manager = ctx.manager;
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
