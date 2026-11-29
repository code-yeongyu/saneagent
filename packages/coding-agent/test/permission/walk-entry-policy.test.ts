import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import type { Rule } from "../../src/core/extensions/builtin/permission-system/types.ts";
import { createWalkEntryPolicy } from "../../src/core/extensions/builtin/permission-system/walk-entry-policy.ts";

function tree() {
	const root = realpathSync(makeTempDir(join(tmpdir(), "walk-entry-policy-")));
	mkdirSync(join(root, "vault"));
	writeFileSync(join(root, "vault", "secret.txt"), "synthetic\n");
	writeFileSync(join(root, "plain.txt"), "synthetic\n");
	return root;
}

const deny = (permission: string, pattern: string): Rule => ({ permission, pattern, action: "deny" });

describe("the walk-entry policy", () => {
	it("#given no attached service #when a walk asks #then it prunes and leaves out every entry", () => {
		const root = tree();
		const policy = createWalkEntryPolicy({ service: () => null, cwd: () => root });
		expect(policy.prunesBelow?.(root, "grep")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "plain.txt"), "grep")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "plain.txt"), "find")).toBe(true);
	});

	it("#given no deny rule anywhere #when a walk asks #then nothing is pruned or left out", () => {
		const root = tree();
		const service = new PermissionService([], []);
		const policy = createWalkEntryPolicy({ service: () => service, cwd: () => root });
		expect(policy.prunesBelow?.(root, "grep")).toBe(false);
		expect(policy.excludesEntry?.(join(root, "vault", "secret.txt"), "grep")).toBe(false);
	});

	it("#given a deny added while the session runs (settings reload or --permission) #when a walk asks #then it holds at once", () => {
		const root = tree();
		let current = new PermissionService([], []);
		const policy = createWalkEntryPolicy({ service: () => current, cwd: () => root });
		expect(policy.prunesBelow?.(root, "grep")).toBe(false);
		current = new PermissionService([deny("grep", join(root, "vault", "**"))], []);
		expect(policy.prunesBelow?.(root, "grep")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "vault", "secret.txt"), "grep")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "plain.txt"), "grep")).toBe(false);
	});

	it("#given a read deny #when grep walks the entry #then it is left out, and a listing tool judges it under list", () => {
		const root = tree();
		const service = new PermissionService([deny("read", join(root, "vault", "**"))], []);
		const policy = createWalkEntryPolicy({ service: () => service, cwd: () => root });
		expect(policy.excludesEntry?.(join(root, "vault", "secret.txt"), "grep")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "vault", "secret.txt"), "find")).toBe(false);
	});

	it("#given a relative deny rule #when an entry is walked by its absolute path #then the cwd-relative spelling matches", () => {
		const root = tree();
		const service = new PermissionService([deny("list", "vault/*")], []);
		const policy = createWalkEntryPolicy({ service: () => service, cwd: () => root });
		expect(policy.excludesEntry?.(join(root, "vault", "secret.txt"), "ls")).toBe(true);
		expect(policy.excludesEntry?.(join(root, "plain.txt"), "ls")).toBe(false);
	});
});
