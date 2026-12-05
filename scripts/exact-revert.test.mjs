#!/usr/bin/env node
// senpi#7969: the changelog gate accepts an auto-revert pull request only when it is exactly `git revert` of a commit on
// its base; anything more (an extra edit, a commit not on main) goes through the normal checks.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { exactRevertOf } from "./exact-revert.mjs";

describe("exactRevertOf", () => {
	let root;
	const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const gitIo = (args, input) => {
		const result = spawnSync("git", args, { cwd: root, encoding: "utf8", input });
		return { status: result.status ?? 1, stdout: result.stdout };
	};
	const write = (path, text) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	let merge;
	let base;

	before(() => {
		root = mkdtempSync(join(tmpdir(), "exact-revert-"));
		git("init", "-q", "-b", "main");
		for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) git("config", key, value);
		write("src/a.ts", "export const a = 1;\n");
		write("src/b.ts", Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n");
		git("add", ".");
		git("commit", "-qm", "base");
		git("switch", "-qc", "fix/a");
		write("src/a.ts", "export const a = 2;\n");
		write("changes/unreleased/7.md", "<!-- changes-log: src/changes.md -->\n");
		git("add", ".");
		git("commit", "-qm", "fix a");
		git("switch", "-q", "main");
		git("merge", "--no-ff", "-qm", "Merge pull request #7 from o/fix/a", "fix/a");
		merge = git("rev-parse", "HEAD");
		// A later main commit shifts line numbers elsewhere; the release then compiles the fragment away.
		write("src/b.ts", `top\n${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n`);
		git("rm", "-q", "changes/unreleased/7.md");
		git("add", ".");
		git("commit", "-qm", "release: v1");
		base = git("rev-parse", "HEAD");
	});

	after(() => rmSync(root, { recursive: true, force: true }));

	const branch = (name, edit) => {
		git("switch", "-qC", name, base);
		git("revert", "--no-edit", "-m", "1", merge);
		edit?.();
		return git("rev-parse", "HEAD");
	};

	it("names the reverted merge for a plain git revert, even after its fragment was released", () => {
		assert.equal(exactRevertOf(base, branch("auto-revert/plain"), gitIo), merge);
	});

	it("rejects a revert that carries another change", () => {
		const head = branch("auto-revert/extra", () => {
			write("src/a.ts", "export const a = 3;\n");
			git("commit", "-qam", "extra");
		});
		assert.equal(exactRevertOf(base, head, gitIo), null);
		const amended = branch("auto-revert/amended", () => {
			write("src/b.ts", "rewritten\n");
			git("commit", "-q", "--amend", "-a", "--no-edit");
		});
		assert.equal(exactRevertOf(base, amended, gitIo), null);
	});

	it("rejects a revert of a commit its base does not contain, even when the change matches one that it does", () => {
		// A side commit makes the same change the release commit made on main; reverting it undoes main's change too.
		git("switch", "-qC", "side", `${base}~1`);
		write("src/b.ts", `top\n${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n`);
		git("commit", "-qam", "side twin of the release change");
		const side = git("rev-parse", "HEAD");
		git("switch", "-qC", "revert-side", base);
		git("revert", "--no-edit", side);
		assert.equal(exactRevertOf(base, git("rev-parse", "HEAD"), gitIo), null);
		git("switch", "-qC", "revert-main", base);
		git("revert", "--no-edit", base);
		assert.equal(exactRevertOf(base, git("rev-parse", "HEAD"), gitIo), base, "control: the same diff reverting main's commit passes");
	});

	it("rejects an ordinary commit", () => {
		git("switch", "-qC", "feature", base);
		write("src/a.ts", "export const a = 1;\n");
		git("commit", "-qam", "This mentions no revert");
		assert.equal(exactRevertOf(base, git("rev-parse", "HEAD"), gitIo), null);
	});
});
