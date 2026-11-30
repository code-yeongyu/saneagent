import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkTargetStat } from "../../../src/core/extensions/builtin/config-reload/config-file-links.ts";
import {
	ConfigReloadWatchEngine,
	type WatchEventListener,
} from "../../../src/core/extensions/builtin/config-reload/watch-engine.ts";

/**
 * senpi#7795 security bounds: following a symlinked config file must not let a link hand the reload
 * trigger to a file another account controls, a pseudo filesystem, a device, a fifo or a directory.
 * Each refusal leaves the link out of the hashed set and is reported once, while the decision is
 * recomputed on every scan.
 */
describe.skipIf(process.platform === "win32")(
	"config-reload refuses unsafe config-file link targets (senpi#7795)",
	() => {
		const roots: string[] = [];
		const engines: ConfigReloadWatchEngine[] = [];
		afterEach(async () => {
			await Promise.all(engines.splice(0).map((engine) => engine.close()));
			vi.useRealTimers();
			for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
		});

		function setup(statLinkTarget?: (path: string) => LinkTargetStat) {
			vi.useFakeTimers();
			const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-7795-security-")));
			roots.push(root);
			const agentDir = join(root, "agent");
			const sharedDir = join(root, "shared");
			mkdirSync(agentDir);
			mkdirSync(sharedDir, { mode: 0o755 });
			const listeners = new Map<string, WatchEventListener>();
			const onRealChange = vi.fn();
			const onLinkRefused = vi.fn();
			const engine = () => {
				const created = new ConfigReloadWatchEngine({
					targets: [
						{
							id: "builtin-global-json",
							kind: "dir",
							path: agentDir,
							allowList: ["models.json", "notes.json"],
							followConfigFileLinks: true,
						},
					],
					subscribe: (path, listener) => {
						listeners.set(path, listener);
						return () => listeners.delete(path);
					},
					onRealChange,
					onLinkRefused,
					...(statLinkTarget ? { statLinkTarget } : {}),
				});
				engines.push(created);
				return created;
			};
			const rescan = () => {
				listeners.get(agentDir)?.("change", "models.json");
				vi.advanceTimersByTime(200);
			};
			const sharedFile = (name: string, mode = 0o644) => {
				const path = join(sharedDir, name);
				writeFileSync(path, `{"${name}":true}`);
				chmodSync(path, mode);
				return path;
			};
			return { agentDir, sharedDir, listeners, onRealChange, onLinkRefused, engine, rescan, sharedFile };
		}

		type RefusalCase = {
			readonly name: string;
			readonly reason: string;
			readonly target: (fixture: ReturnType<typeof setup>) => string;
			readonly stat?: (path: string) => LinkTargetStat;
			readonly skip?: boolean;
		};

		const otherUid = (path: string): LinkTargetStat => {
			const real = statSync(path);
			return { uid: real.uid + 1, mode: real.mode, isFile: () => real.isFile() };
		};

		const cases: RefusalCase[] = [
			{
				name: "a target owned by another user",
				reason: "target is owned by another user",
				target: ({ sharedFile }) => sharedFile("models.json"),
				stat: otherUid,
			},
			{
				name: "a group-writable target",
				reason: "target is group- or world-writable",
				target: ({ sharedFile }) => sharedFile("models.json", 0o664),
			},
			{
				name: "a world-writable target",
				reason: "target is group- or world-writable",
				target: ({ sharedFile }) => sharedFile("models.json", 0o646),
			},
			{
				name: "a device (/dev/null)",
				reason: "target is on a pseudo filesystem",
				target: () => "/dev/null",
			},
			{
				name: "a /proc file",
				reason: "target is on a pseudo filesystem",
				target: () => "/proc/self/status",
				skip: process.platform !== "linux",
			},
			{
				name: "a fifo",
				reason: "target is not a regular file",
				target: ({ sharedDir }) => {
					const fifo = join(sharedDir, "models.fifo");
					execFileSync("mkfifo", [fifo]);
					return fifo;
				},
			},
			{
				name: "a directory",
				reason: "target is not a regular file",
				target: ({ sharedDir }) => sharedDir,
			},
		];

		for (const refusal of cases) {
			it.skipIf(refusal.skip ?? false)(`refuses ${refusal.name}, hashes nothing and reports it once`, () => {
				const fixture = setup(refusal.stat);
				const link = join(fixture.agentDir, "models.json");
				const target = refusal.target(fixture);
				symlinkSync(target, link);

				const engine = fixture.engine();
				fixture.rescan();
				fixture.rescan();

				expect(engine.getBaselineSnapshot().size).toBe(0);
				expect([...fixture.listeners.keys()]).toEqual([fixture.agentDir]);
				expect(fixture.onRealChange).not.toHaveBeenCalled();
				expect(fixture.onLinkRefused.mock.calls).toEqual([[link, realpathSync(target), refusal.reason]]);
			});
		}

		it("ignores a link whose name is not a built-in config file, even on an opted-in target", () => {
			const fixture = setup();
			symlinkSync(fixture.sharedFile("notes.json"), join(fixture.agentDir, "notes.json"));

			const engine = fixture.engine();

			expect(engine.getBaselineSnapshot().size).toBe(0);
			expect(fixture.onLinkRefused).not.toHaveBeenCalled();
		});

		it("re-evaluates a refused link on the next scan instead of caching the decision", () => {
			const fixture = setup();
			const link = join(fixture.agentDir, "models.json");
			const target = fixture.sharedFile("models.json", 0o664);
			symlinkSync(target, link);
			fixture.engine();

			chmodSync(target, 0o644);
			fixture.rescan();

			expect(fixture.onRealChange.mock.calls).toEqual([[{ changedPaths: [link], created: [link], deleted: [] }]]);
			expect([...fixture.listeners.keys()]).toEqual([fixture.agentDir, fixture.sharedDir]);
		});

		it("hashes the followed target through the engine's own file reader", () => {
			const fixture = setup();
			const target = fixture.sharedFile("models.json");
			symlinkSync(target, join(fixture.agentDir, "models.json"));
			const hashFile = vi.fn(() => "hash");

			engines.push(
				new ConfigReloadWatchEngine({
					targets: [
						{
							id: "builtin-global-json",
							kind: "dir",
							path: fixture.agentDir,
							allowList: ["models.json"],
							followConfigFileLinks: true,
						},
					],
					subscribe: () => () => {},
					onRealChange: vi.fn(),
					hashFile,
				}),
			);

			expect(hashFile.mock.calls).toEqual([[target]]);
		});
	},
);
