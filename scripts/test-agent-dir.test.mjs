import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { quarantineAgentDirEnv, realAccountHome } from "./test-agent-dir.mjs";

test("quarantineAgentDirEnv replaces every inherited agent-dir lane with the run's own dir", () => {
	const root = mkdtempSync(join(tmpdir(), "agent-dir-quarantine-"));
	try {
		const inherited = {
			OMO_CODING_AGENT_DIR: "/home/user/.omo/agent",
			SENPI_CODING_AGENT_DIR: "/home/user/.omo/agent",
			PI_CODING_AGENT_DIR: "/home/user/.pi/agent",
			UNRELATED: "keep",
		};

		const next = quarantineAgentDirEnv(inherited, root);

		assert.deepEqual(next, {
			UNRELATED: "keep",
			SENPI_CODING_AGENT_DIR: join(root, "agent"),
			SENPI_TEST_AGENT_DIR_GUARD: "1",
			SENPI_TEST_AGENT_DIR_GUARD_HOME: realAccountHome(),
		});
		assert.ok(existsSync(join(root, "agent")));
		assert.equal(inherited.OMO_CODING_AGENT_DIR, "/home/user/.omo/agent");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("importing the shared vitest.base.ts leaves the agent dir alone (evals read the real one)", () => {
	const repoRoot = new URL("..", import.meta.url).pathname;
	const probe = spawnSync(
		"bun",
		["-e", 'await import("./vitest.base.ts"); process.stdout.write(process.env.SENPI_CODING_AGENT_DIR ?? "");'],
		{ cwd: repoRoot, env: { ...process.env, SENPI_CODING_AGENT_DIR: "/home/user/.senpi/agent", SENPI_TEST_AGENT_DIR_GUARD: "" }, encoding: "utf8" },
	);

	assert.equal(probe.status, 0, probe.stderr);
	assert.equal(probe.stdout, "/home/user/.senpi/agent");
});

test("a copy of vitest.base.ts alone resolves, as the evals Docker image ships it", () => {
	const repoRoot = new URL("..", import.meta.url).pathname;
	const image = mkdtempSync(join(tmpdir(), "evals-image-"));
	try {
		copyFileSync(join(repoRoot, "vitest.base.ts"), join(image, "vitest.base.ts"));
		symlinkSync(join(repoRoot, "node_modules"), join(image, "node_modules"), "dir");
		const probe = spawnSync("bun", ["-e", 'await import("./vitest.base.ts"); process.stdout.write("RESOLVED");'], {
			cwd: image,
			encoding: "utf8",
		});

		assert.equal(probe.status, 0, probe.stderr);
		assert.equal(probe.stdout, "RESOLVED");
	} finally {
		rmSync(image, { recursive: true, force: true });
	}
});

test("quarantineAgentDirEnv leaves the env alone under SENPI_TEST_USE_REAL_AGENT_DIR=1", () => {
	const inherited = { SENPI_TEST_USE_REAL_AGENT_DIR: "1", SENPI_CODING_AGENT_DIR: "/home/user/.senpi/agent" };

	assert.equal(quarantineAgentDirEnv(inherited, "/unused"), inherited);
});

test("quarantineAgentDirEnv keeps the agent dir private under umask 0002 (senpi#4541)", { skip: process.platform === "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "agent-dir-quarantine-"));
	const previous = process.umask(0o002);
	try {
		const next = quarantineAgentDirEnv({}, root);

		assert.equal(lstatSync(next.SENPI_CODING_AGENT_DIR).mode & 0o077, 0);
	} finally {
		process.umask(previous);
		rmSync(root, { recursive: true, force: true });
	}
});

// senpi#8527: Bun answers $HOME for os.userInfo().homedir, so a redirected HOME would make the harness record the
// wrong home. This file runs on Node, whose own lookup is the account database.
test("the recorded account home is the account's under Node and Bun, whatever HOME says", () => {
	const redirected = mkdtempSync(join(tmpdir(), "agent-dir-redirected-home-"));
	try {
		const harness = new URL("./test-agent-dir.mjs", import.meta.url).href;
		const script = `import(${JSON.stringify(harness)}).then((m) => process.stdout.write(m.realAccountHome()));`;
		for (const runtime of [process.execPath, "bun"]) {
			const probe = spawnSync(runtime, ["-e", script], {
				env: { ...process.env, HOME: redirected, USERPROFILE: redirected },
				encoding: "utf8",
			});
			assert.equal(probe.status, 0, `${runtime}: ${probe.stderr}`);
			assert.equal(probe.stdout, userInfo().homedir, runtime);
		}
	} finally {
		rmSync(redirected, { recursive: true, force: true });
	}
});
