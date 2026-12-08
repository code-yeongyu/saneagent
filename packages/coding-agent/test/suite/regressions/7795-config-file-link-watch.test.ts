import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync as writeAnyFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConfigReloadWatchEngine,
	type WatchEventListener,
	type WatchTarget,
} from "../../../src/core/extensions/builtin/config-reload/watch-engine.ts";

/**
 * senpi#7795: `<agentDir>/models.json` may be a symlink to a file elsewhere (an app sharing the user's
 * sign-in files with a per-profile engine). The watcher skipped every symlink, so neither a new link
 * nor a changed target reloaded the config, and a live model switch was refused until restart.
 */
const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");
// A followed target outside the agent dir must not be group- or world-writable, whatever the umask.
const writeFileSync = (path: string, content: string) => writeAnyFile(path, content, { mode: 0o644 });

function probe() {
	const listeners = new Map<string, WatchEventListener>();
	return {
		subscribe: (path: string, listener: WatchEventListener) => {
			listeners.set(path, listener);
			return () => listeners.delete(path);
		},
		emitFrom: (directory: string, filename: string) => listeners.get(directory)?.("change", filename),
		watchedPaths: () => [...listeners.keys()],
	};
}

describe.skipIf(process.platform === "win32")("config-reload follows a symlinked config file (senpi#7795)", () => {
	const roots: string[] = [];
	const engines: ConfigReloadWatchEngine[] = [];
	afterEach(async () => {
		await Promise.all(engines.splice(0).map((engine) => engine.close()));
		vi.useRealTimers();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function setup(target: Partial<WatchTarget> = {}) {
		vi.useFakeTimers();
		const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-7795-")));
		roots.push(root);
		const agentDir = join(root, "agent");
		const sharedDir = join(root, "shared");
		mkdirSync(agentDir);
		mkdirSync(sharedDir);
		const source = probe();
		const onRealChange = vi.fn();
		const onError = vi.fn();
		const start = () => {
			const engine = new ConfigReloadWatchEngine({
				targets: [
					{
						id: "builtin-global-json",
						kind: "dir",
						path: agentDir,
						allowList: ["settings.json", "models.json"],
						followConfigFileLinks: true,
						...target,
					},
				],
				subscribe: source.subscribe,
				onRealChange,
				onError,
			});
			engines.push(engine);
			return engine;
		};
		const settle = (directory: string, filename: string) => {
			source.emitFrom(directory, filename);
			vi.advanceTimersByTime(200);
		};
		return { agentDir, sharedDir, link: join(agentDir, "models.json"), source, onRealChange, onError, start, settle };
	}

	it("hashes the link target's content and reports a change of the target as the link path", () => {
		const { agentDir, sharedDir, link, source, onRealChange, start, settle } = setup();
		const target = join(sharedDir, "models.json");
		writeFileSync(target, "before");
		symlinkSync(target, link);

		const engine = start();
		expect(engine.getBaselineSnapshot()).toEqual(new Map([[link, sha256("before")]]));
		expect(source.watchedPaths()).toEqual([agentDir, sharedDir]);

		writeFileSync(target, "after");
		settle(sharedDir, "models.json");
		expect(onRealChange.mock.calls).toEqual([[{ changedPaths: [link], created: [], deleted: [] }]]);
	});

	it("reports a link created after the scan, then follows its target", () => {
		const { agentDir, sharedDir, link, onRealChange, start, settle } = setup();
		const target = join(sharedDir, "models.json");
		writeFileSync(target, "one");
		start();

		symlinkSync(target, link);
		settle(agentDir, "models.json");
		writeFileSync(target, "two");
		settle(sharedDir, "models.json");

		expect(onRealChange.mock.calls).toEqual([
			[{ changedPaths: [link], created: [link], deleted: [] }],
			[{ changedPaths: [link], created: [], deleted: [] }],
		]);
	});

	it("reports a re-pointed link and moves the target watch to the new directory", () => {
		const { agentDir, sharedDir, link, source, onRealChange, start, settle } = setup();
		const otherDir = join(sharedDir, "other");
		mkdirSync(otherDir);
		writeFileSync(join(sharedDir, "models.json"), "first");
		writeFileSync(join(otherDir, "models.json"), "second");
		symlinkSync(join(sharedDir, "models.json"), link);
		start();

		rmSync(link);
		symlinkSync(join(otherDir, "models.json"), link);
		settle(agentDir, "models.json");

		expect(onRealChange.mock.calls).toEqual([[{ changedPaths: [link], created: [], deleted: [] }]]);
		expect(source.watchedPaths()).toEqual([agentDir, otherDir]);
	});

	it("maps a change of a target inside the watched directory to the link", () => {
		const { agentDir, link, onRealChange, start, settle } = setup();
		const target = join(agentDir, "models.real.json");
		writeFileSync(target, "before");
		symlinkSync(target, link);
		start();

		writeFileSync(target, "after");
		settle(agentDir, "models.real.json");

		expect(onRealChange.mock.calls).toEqual([[{ changedPaths: [link], created: [], deleted: [] }]]);
	});

	it("treats a dangling link as missing until its target appears", () => {
		const { agentDir, sharedDir, link, onRealChange, onError, start, settle } = setup();
		const target = join(sharedDir, "models.json");
		symlinkSync(target, link);
		const engine = start();
		settle(agentDir, "models.json");
		settle(agentDir, "models.json");
		expect(engine.getBaselineSnapshot().size).toBe(0);
		expect(onRealChange).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();

		writeFileSync(target, "now");
		settle(agentDir, "models.json");
		expect(onRealChange.mock.calls).toEqual([[{ changedPaths: [link], created: [link], deleted: [] }]]);
	});

	it("never descends a symlinked directory", () => {
		const { agentDir, sharedDir, source, start } = setup({ kind: "dir-recursive", allowList: undefined });
		writeFileSync(join(sharedDir, "prompt.md"), "outside");
		symlinkSync(sharedDir, join(agentDir, "linked"));
		symlinkSync(sharedDir, join(agentDir, "models.json"));

		const engine = start();
		expect(engine.getBaselineSnapshot().size).toBe(0);
		expect(source.watchedPaths()).toEqual([agentDir]);
	});

	it("follows no link for a target that did not opt in (an external registration)", () => {
		const { sharedDir, link, source, start } = setup({ followConfigFileLinks: undefined });
		writeFileSync(join(sharedDir, "models.json"), "content");
		symlinkSync(join(sharedDir, "models.json"), link);

		const engine = start();
		expect(engine.getBaselineSnapshot().size).toBe(0);
		expect(source.watchedPaths()).not.toContain(sharedDir);
	});
});
