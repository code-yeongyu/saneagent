#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./pty-prebuild-place.sh", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/pty-prebuild-refresh.yml", import.meta.url), "utf8");
const PREBUILD = "packages/pty/native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node";

const dirs = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function machO(fill) {
	const bytes = Buffer.alloc(96 * 1024, fill);
	Buffer.from("cffaedfe0c000001000000000600000010000000", "hex").copy(bytes);
	return bytes;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(cwd, ...args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv(cwd) }).trim();
}

function gitEnv(root) {
	return { ...process.env, HOME: join(root, "..", "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

// A checkout shaped like the commit job's: the prebuild tracked at mode 100755, plus a home directory and a
// sentinel path that a hijacked fsmonitor or hook would write to.
function fixture(build) {
	const base = mkdtempSync(join(tmpdir(), "senpi-pty-prebuild-place-"));
	dirs.push(base);
	const repo = join(base, "repo");
	mkdirSync(join(base, "home"));
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "fixture");
	git(repo, "config", "user.email", "fixture@example.invalid");
	build(repo);
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "fixture");
	const sentinel = join(base, "executed");
	const hijack = join(repo, "hijack.sh");
	writeFileSync(hijack, `#!/bin/sh\necho "$0 $*" >> '${sentinel}'\n`);
	chmodSync(hijack, 0o755);
	return { base, repo, sentinel, hijack };
}

function writePrebuild(repo, bytes) {
	mkdirSync(join(repo, dirname(PREBUILD)), { recursive: true });
	writeFileSync(join(repo, PREBUILD), bytes);
	chmodSync(join(repo, PREBUILD), 0o755);
}

function bash(base, argv) {
	const result = spawnSync("bash", argv, {
		encoding: "utf8",
		env: {
			...process.env,
			HOME: join(base, "home"),
			GIT_AUTHOR_NAME: "YeonGyu-Kim",
			GIT_AUTHOR_EMAIL: "code.yeon.gyu@gmail.com",
			PLACE_SCRIPT: script,
		},
	});
	return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
}

const run = (base, ...args) => bash(base, [script, ...args]);
// Sources the script, redefines one of its functions with `stub`, then calls `command` with the remaining arguments.
const runStubbed = (base, stub, command, ...args) =>
	bash(base, ["-c", `source "$PLACE_SCRIPT"\n${stub}\n${command} "$@"`, "stubbed", ...args]);

function artifact(base, bytes) {
	const file = join(base, "artifact.node");
	writeFileSync(file, bytes);
	return file;
}

const configBytes = (repo) => readFileSync(join(repo, ".git", "config"));

describe("pty-prebuild-place.sh", () => {
	it("places a changed prebuild and commits only that path", () => {
		const { base, repo } = fixture((repo) => writePrebuild(repo, machO(1)));
		const before = configBytes(repo);
		const next = machO(2);
		const digest = run(base, "config-digest", repo).stdout;

		const placed = run(base, "place", repo, PREBUILD, artifact(base, next), sha256(next));
		assert.equal(placed.status, 0, placed.stderr);
		assert.equal(placed.stdout, "changed=true");
		assert.deepEqual(readFileSync(join(repo, PREBUILD)), next);

		const message = join(base, "message");
		writeFileSync(message, "build(pty): rebuild\n");
		const committed = run(base, "commit", repo, PREBUILD, message, digest);
		assert.equal(committed.status, 0, committed.stderr);
		assert.equal(git(repo, "rev-parse", "HEAD"), committed.stdout);
		assert.equal(git(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"), PREBUILD);
		assert.equal(git(repo, "ls-tree", "HEAD", "--", PREBUILD).split(" ")[0], "100755");
		assert.equal(git(repo, "log", "-1", "--format=%an <%ae> / %cn <%ce>"), "YeonGyu-Kim <code.yeon.gyu@gmail.com> / YeonGyu-Kim <code.yeon.gyu@gmail.com>");
		assert.deepEqual(configBytes(repo), before);
	});

	it("reports changed=false when the checked-in bytes already match", () => {
		const bytes = machO(3);
		const { base, repo } = fixture((repo) => writePrebuild(repo, bytes));
		const placed = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
		assert.equal(placed.status, 0, placed.stderr);
		assert.equal(placed.stdout, "changed=false");
	});

	// The senpi#8418 P1: a tracked symlink at the destination (or above it) pointing into .git.
	for (const [name, link, target] of [
		["the prebuild itself", PREBUILD, "../../../../../.git/config"],
		["a parent directory", "packages/pty/native/prebuilds", "../../../.git"],
	]) {
		it(`refuses a symlink at ${name} and leaves .git/config untouched`, () => {
			const { base, repo } = fixture((repo) => {
				mkdirSync(join(repo, dirname(link)), { recursive: true });
				symlinkSync(target, join(repo, link));
			});
			const before = configBytes(repo);
			const bytes = machO(4);
			const placed = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
			assert.notEqual(placed.status, 0);
			assert.match(placed.stderr, /symlink|mode 120000/);
			assert.equal(placed.stdout, "");
			assert.deepEqual(configBytes(repo), before);
		});
	}

	// The write alone, with the path checks stubbed out: rename(2) replaces a link at the destination, where a copy or
	// a redirect would write the artifact into whatever the link points at.
	it("replaces a symlink at the destination instead of writing through it", () => {
		const { base, repo } = fixture((repo) => writePrebuild(repo, machO(1)));
		const outside = join(base, "outside.node");
		writeFileSync(outside, machO(9));
		rmSync(join(repo, PREBUILD));
		symlinkSync(outside, join(repo, PREBUILD));
		const bytes = machO(10);
		const stub = 'check_destination() { printf "%s/%s\\n" "$(realpath -e -- "$1")" "$2"; }';
		const placed = runStubbed(base, stub, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
		assert.equal(placed.status, 0, placed.stderr);
		assert.equal(placed.stdout, "changed=true");
		assert.equal(lstatSync(join(repo, PREBUILD)).isSymbolicLink(), false);
		assert.deepEqual(readFileSync(join(repo, PREBUILD)), bytes);
		assert.deepEqual(readFileSync(outside), machO(9));
	});

	// HEAD tracks a symlink or a directory at the destination while the work tree holds a plain file there, so every
	// work-tree check passes and only the ls-tree mode check can refuse.
	for (const [mode, build] of [
		["120000", (repo) => {
			mkdirSync(join(repo, dirname(PREBUILD)), { recursive: true });
			symlinkSync("elsewhere", join(repo, PREBUILD));
		}],
		["040000", (repo) => {
			mkdirSync(join(repo, PREBUILD), { recursive: true });
			writeFileSync(join(repo, PREBUILD, "inner"), "x");
		}],
	]) {
		it(`refuses a destination HEAD tracks with mode ${mode}, whatever the work tree holds`, () => {
			const { base, repo } = fixture(build);
			rmSync(join(repo, PREBUILD), { force: true, recursive: true });
			writePrebuild(repo, machO(1));
			const bytes = machO(11);
			const placed = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
			assert.notEqual(placed.status, 0);
			assert.match(placed.stderr, new RegExp(`HEAD tracks \\S+ with mode ${mode}, not a regular file`));
			assert.deepEqual(readFileSync(join(repo, PREBUILD)), machO(1));
		});
	}

	// Each of these parents exists, is no symlink and resolves in place, so only the .git component check refuses.
	it("refuses a .git component in any letter case", () => {
		const { base, repo } = fixture((repo) => writePrebuild(repo, machO(1)));
		mkdirSync(join(repo, ".GIT"));
		mkdirSync(join(repo, "packages", ".Git"), { recursive: true });
		const before = configBytes(repo);
		const bytes = machO(5);
		const file = artifact(base, bytes);
		for (const rel of [".git/senpi_pty.node", ".GIT/senpi_pty.node", "packages/.Git/senpi_pty.node"]) {
			const placed = run(base, "place", repo, rel, file, sha256(bytes));
			assert.notEqual(placed.status, 0, rel);
			assert.match(placed.stderr, /is under \.git/, rel);
			assert.equal(existsSync(join(repo, rel)), false, rel);
		}
		assert.deepEqual(configBytes(repo), before);
	});

	it("refuses an absolute destination or one with .. components", () => {
		const { base, repo } = fixture((repo) => writePrebuild(repo, machO(1)));
		const bytes = machO(5);
		const file = artifact(base, bytes);
		for (const rel of ["packages/../.git/config", "/etc/passwd"]) {
			const placed = run(base, "place", repo, rel, file, sha256(bytes));
			assert.notEqual(placed.status, 0, rel);
		}
	});

	it("refuses an artifact that is git config text, or that does not match the digest", () => {
		const { base, repo, hijack } = fixture((repo) => writePrebuild(repo, machO(1)));
		const config = Buffer.concat([Buffer.from(`[core]\n\tfsmonitor = ${hijack}\n`), Buffer.alloc(96 * 1024, 0x20)]);
		const notMachO = run(base, "place", repo, PREBUILD, artifact(base, config), sha256(config));
		assert.notEqual(notMachO.status, 0);
		assert.match(notMachO.stderr, /not a Mach-O 64-bit arm64 dylib/);

		const bytes = machO(6);
		const wrongDigest = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(machO(7)));
		assert.notEqual(wrongDigest.status, 0);
		assert.match(wrongDigest.stderr, /sha256 differs/);
	});

	it("never runs a configured fsmonitor or a hook, from .git/config, the global config or .git/hooks", () => {
		const { base, repo, sentinel, hijack } = fixture((repo) => writePrebuild(repo, machO(1)));
		git(repo, "config", "core.fsmonitor", hijack);
		writeFileSync(join(base, "home", ".gitconfig"), `[core]\n\tfsmonitor = ${hijack}\n\thooksPath = ${join(repo, ".git", "hooks")}\n`);
		for (const hook of ["pre-commit", "post-commit", "reference-transaction", "post-index-change"]) {
			writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\nexec '${hijack}' ${hook}\n`);
			chmodSync(join(repo, ".git", "hooks", hook), 0o755);
		}
		// The fixture's own git (fsmonitor live) proves the hijack works when nothing neutralizes it.
		spawnSync("git", ["-C", repo, "status", "--porcelain"], { env: gitEnv(repo) });
		assert.ok(existsSync(sentinel), "the control run should execute the configured fsmonitor");
		rmSync(sentinel);

		const digest = run(base, "config-digest", repo).stdout;
		const bytes = machO(8);
		const placed = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
		assert.equal(placed.stdout, "changed=true", placed.stderr);
		const message = join(base, "message");
		writeFileSync(message, "build(pty): rebuild\n");
		const committed = run(base, "commit", repo, PREBUILD, message, digest);
		assert.equal(committed.status, 0, committed.stderr);
		assert.equal(existsSync(sentinel), false, existsSync(sentinel) ? readFileSync(sentinel, "utf8") : "");
	});

	it("refuses to commit, before touching HEAD, when .git/config changed between place and commit", () => {
		const { base, repo } = fixture((repo) => writePrebuild(repo, machO(1)));
		const digest = run(base, "config-digest", repo).stdout;
		const head = git(repo, "rev-parse", "HEAD");
		const bytes = machO(12);
		const placed = run(base, "place", repo, PREBUILD, artifact(base, bytes), sha256(bytes));
		assert.equal(placed.stdout, "changed=true", placed.stderr);
		git(repo, "config", "core.fsmonitor", "true");
		const message = join(base, "message");
		writeFileSync(message, "x\n");
		const committed = run(base, "commit", repo, PREBUILD, message, digest);
		assert.notEqual(committed.status, 0);
		assert.match(committed.stderr, /\.git\/config changed since checkout/);
		assert.equal(git(repo, "rev-parse", "HEAD"), head);
	});
});

describe("pty-prebuild-refresh.yml commit job", () => {
	const commitJob = workflow.slice(workflow.indexOf("\n  commit:\n"));
	const steps = commitJob.split(/\n      - name: /).slice(1);
	const step = (name) => steps.find((s) => s.startsWith(name)) ?? assert.fail(`no step '${name}'`);

	it("runs the placement script from the workflow's own commit, not the pull request's tree", () => {
		assert.match(commitJob, /ref: \$\{\{ github\.workflow_sha \}\}/);
		assert.match(step("Place prebuild"), /"\$\{TRUSTED\}\/scripts\/pty-prebuild-place\.sh" place/);
		assert.match(step("Commit prebuild"), /"\$\{TRUSTED\}\/scripts\/pty-prebuild-place\.sh" commit/);
	});

	it("exposes the push token only to the push step, which runs no git command but push", () => {
		const withToken = steps.filter((s) => s.includes("secrets.UPSTREAM_AUTOMATION_TOKEN"));
		assert.equal(withToken.length, 1);
		assert.ok(withToken[0].startsWith("Push"), withToken[0].split("\n")[0]);
		const invocations = [...withToken[0].matchAll(/(?:^|[\s;&|(])git\s+(\S+)\s+(\S+)/g)].map((m) => [m[1], m[2]]);
		assert.deepEqual(invocations, [['"${git_args[@]}"', "push"]]);
		assert.match(withToken[0], /core\.fsmonitor=false/);
		assert.match(withToken[0], /core\.hooksPath=\/dev\/null/);
		assert.match(withToken[0], /GIT_CONFIG_NOSYSTEM=1/);
		// The digest is computed in the step itself: nothing the token step executes comes from a path an artifact could
		// overwrite.
		assert.match(withToken[0], /sha256sum "\$\{CHECKOUT\}\/\.git\/config"/);
		assert.doesNotMatch(withToken[0], /TRUSTED|pty-prebuild-place/);
	});
});
