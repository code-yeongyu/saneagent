// senpi#5349 / code-yeongyu/oh-my-openagent#12096 (L2): the PATH shims judge `kill`, `pkill` and `killall` on their
// real, expanded argv before the real binary runs (DESIGN-12096 §4' L2, amendment A8).
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KILL_GUARD_SHIM_MARKER } from "../../src/core/kill-guard/runtime.ts";
import {
	createShimFixture,
	type OwnedSleeper,
	PROTECTED,
	posix,
	type ShimFixture,
	SYSTEM_PATH,
	spawnOwnedSleeper,
	TAG,
	writeExecutable,
} from "./shim-fixtures.ts";

// senpi#5408: every pid an allowed `kill` names is a sleeper this file spawned as leader of its own group, so a
// regression that let the call past the recording fake signals only a child of this test.
let f: ShimFixture;
let first: OwnedSleeper;
let second: OwnedSleeper;
beforeAll(() => {
	f = createShimFixture();
	first = spawnOwnedSleeper();
	second = spawnOwnedSleeper();
});
afterAll(() => {
	first.stop();
	second.stop();
	f.cleanup();
});

const missingJudge = () => ({ exec: join(f.root, "uninstalled-senpi") });
/** The allowed-kill cases protect only pid 1: a sleeper the host happened to give the fixture's PROTECTED pid stays allowed. */
const ownedEnv = () => f.env({}, { protectedPids: [1] });

describe.runIf(posix)("PATH shims", () => {
	it('judges the expanded pattern of `pkill -f "$P"` and runs the real pkill with the argv unchanged (C10)', () => {
		const result = f.run("/bin/sh", `P='vite --port 5173'; pkill -f "$P"`, f.env());
		expect(result.status).toBe(0);
		expect(result.judge).toMatch(/^fake-judge \[__kill-guard\] \[check\] \[--vantage\] \[\d+\] \[--\] /);
		expect(result.judge).toContain("[--] [pkill] [-f] [vite --port 5173]\n");
		expect(result.real).toBe("pkill [-f] [vite --port 5173]\n");
	});

	it("refuses with 126 and never starts the real binary when the judge refuses (C30)", () => {
		const result = f.run("/bin/sh", `P='a||b'; sh -c "pkill -f '$P'"`, f.env({ FAKE_JUDGE_MODE: "refuse" }));
		expect(result.status).toBe(126);
		expect(result.judge).toContain("[--] [pkill] [-f] [a||b]\n");
		expect(result.stderr).toContain(TAG);
		expect(result.real).toBe("");
	});

	it.each(["killall -u someone", "pkill -x node"])("puts `%s` through the judge too", (command) => {
		const result = f.run("/bin/sh", command, f.env({ FAKE_JUDGE_MODE: "refuse" }));
		expect(result.status).toBe(126);
		expect(result.judge).toContain(`[--] [${command.split(" ").join("] [")}]\n`);
		expect(result.real).toBe("");
	});

	it.each(["fail", "hang"])("fails closed when the judge is present but ends with %s (A8)", (mode) => {
		const result = f.run("/bin/sh", "pkill -f 'vite --port 5173'", f.env({ FAKE_JUDGE_MODE: mode }));
		expect(result.status).toBe(126);
		expect(result.stderr).toContain(`${TAG} refused (R5 UNKNOWN)`);
		expect(result.real).toBe("");
	});

	it("runs the real binary with one notice when the judge is missing (A8)", () => {
		const result = f.run("/bin/sh", "pkill -f 'vite --port 5173'", f.env({}, missingJudge()));
		expect(result.status).toBe(0);
		expect(result.real).toBe("pkill [-f] [vite --port 5173]\n");
		expect(result.stderr.split("\n").filter((line) => line.includes(TAG))).toHaveLength(1);
		expect(result.stderr).toContain("not installed");
	});

	it("runs a judge entry script through the runtime when one is configured (npm layout)", () => {
		const result = f.run("/bin/sh", "pkill -x node", f.env({}, { exec: "/bin/sh", entry: f.fakeJudge }));
		expect(result.status).toBe(0);
		expect(result.judge).toContain("[--] [pkill] [-x] [node]\n");
		expect(result.real).toBe("pkill [-x] [node]\n");
	});

	it("starts the judge without BUN_BE_BUN and with ELECTRON_RUN_AS_NODE", () => {
		const result = f.run("/bin/sh", "pkill -x node", f.env({ BUN_BE_BUN: "1" }));
		expect(result.status).toBe(0);
		expect(result.judge).toContain("env ELECTRON_RUN_AS_NODE=1 BUN_BE_BUN=unset\n");
		expect(result.real).toBe("pkill [-x] [node]\n");
	});

	it("takes the sh fast path for literal positive pids: no judge, argv unchanged (C1, A8)", () => {
		const result = f.run("/bin/sh", `env kill -TERM ${first.pid} ${second.pid}`, ownedEnv());
		expect(result.status).toBe(0);
		expect(result.judge).toBe("");
		expect(result.real).toBe(`kill [-TERM] [${first.pid}] [${second.pid}]\n`);
	});

	it.each(["kill -1", "kill -9 -1", "kill -- -1", "kill -s KILL -1", "kill -TERM 12 -1"])(
		"refuses `env %s` in sh before anything else runs (R3)",
		(command) => {
			const result = f.run("/bin/sh", `env ${command}`, f.env());
			expect(result.status).toBe(126);
			expect(result.stderr).toContain(`${TAG} refused (R3 ALL_PROCESSES)`);
			expect(result.judge).toBe("");
			expect(result.real).toBe("");
		},
	);

	// procps reads a target before `--` by its first digit: `kill -9 -1429035` is kill(-1) (2026-11-14 incident).
	it.each([
		["kill -9 -1429035", "R3 ALL_PROCESSES"],
		["kill -s 9 -1429035", "R3 ALL_PROCESSES"],
		["kill --signal=KILL -1429035", "R3 ALL_PROCESSES"],
		["kill -1429035", "R3 ALL_PROCESSES"],
		["kill -9 -15", "R3 ALL_PROCESSES"],
		["kill -TERM 4242 -1abc", "R3 ALL_PROCESSES"],
		["kill -9 -2429035", "R4 GROUP"],
		["kill -94", "R4 GROUP"],
	])("refuses `env %s` in sh with the judge missing (%s)", (command, rule) => {
		const result = f.run("/bin/sh", `env ${command}`, f.env({}, missingJudge()));
		expect(result.status).toBe(126);
		expect(result.stderr).toContain(`${TAG} refused (${rule})`);
		expect(result.stderr).toContain("`kill -9 -- -<pgid>`");
		expect(result.real).toBe("");
	});

	it("passes a group after `--` and a signal number to the judge or the real binary as before", () => {
		const group = f.run("/bin/sh", "env kill -9 -- -1429035", f.env());
		expect(group.status).toBe(0);
		expect(group.judge).toContain("[--] [kill] [-9] [--] [-1429035]\n");
		expect(group.real).toBe("kill [-9] [--] [-1429035]\n");

		const signal = f.run("/bin/sh", "env kill -15 4242", f.env());
		expect(signal.status).toBe(0);
		expect(signal.judge).toBe("");
		expect(signal.real).toBe("kill [-15] [4242]\n");
	});

	it("sends a protected literal pid to the judge, and refuses it when the judge is missing (A8)", () => {
		const judged = f.run("/bin/sh", `env kill ${PROTECTED}`, f.env({ FAKE_JUDGE_MODE: "refuse" }));
		expect(judged.status).toBe(126);
		expect(judged.judge).toContain(`[--] [kill] [${PROTECTED}]\n`);
		expect(judged.real).toBe("");

		const missing = f.run("/bin/sh", `env kill ${PROTECTED}`, f.env({}, missingJudge()));
		expect(missing.status).toBe(126);
		expect(missing.stderr).toContain(`${TAG} refused (R2 PROTECTED_TARGET)`);
		expect(missing.real).toBe("");
	});

	it("sees the pids `xargs kill` read, and judges a protected one (C12)", () => {
		const narrow = f.run("/bin/sh", `printf '${first.pid}\\n${second.pid}\\n' | xargs kill`, ownedEnv());
		expect(narrow.status).toBe(0);
		expect(narrow.judge).toBe("");
		expect(narrow.real).toBe(`kill [${first.pid}] [${second.pid}]\n`);

		const guarded = f.run("/bin/sh", `printf '${PROTECTED}\\n' | xargs kill`, f.env({ FAKE_JUDGE_MODE: "refuse" }));
		expect(guarded.status).not.toBe(0);
		expect(guarded.judge).toContain(`[--] [kill] [${PROTECTED}]\n`);
		expect(guarded.real).toBe("");
	});

	it("skips its own directory and every other kill-guard shim directory when it looks for the real binary", () => {
		const other = join(f.root, "other-version");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, KILL_GUARD_SHIM_MARKER), "");
		writeExecutable(join(other, "pkill"), '#!/bin/sh\necho shadow >> "$LOG"\nexit 0\n');
		const path = `${f.shims}:${other}:${f.realDir}:${SYSTEM_PATH}`;
		const result = f.run("/bin/sh", "pkill -x node", f.env({}, {}, path));
		expect(result.status).toBe(0);
		expect(result.real).toBe("pkill [-x] [node]\n");
	});

	it("ends when PATH holds symlinks to a shim, and runs the real binary once", () => {
		const links = [join(f.root, "links-a"), join(f.root, "links-b")];
		for (const dir of links) {
			mkdirSync(dir);
			symlinkSync(join(f.shims, "pkill"), join(dir, "pkill"));
		}
		const path = [f.shims, ...links, f.realDir, SYSTEM_PATH].join(":");
		const result = f.run("/bin/sh", "pkill -x node", f.env({}, {}, path));
		expect(result.status).toBe(0);
		expect(result.real).toBe("pkill [-x] [node]\n");
	});
});
