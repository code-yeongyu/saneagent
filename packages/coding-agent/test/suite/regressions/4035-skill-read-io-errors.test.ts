// #4035 item 3: a project skill file that is missing or unreadable fails closed with a plain load error naming the
// path and the errno; only a real escape (or a changed file identity) is a blocked skill link.
import { vi } from "vitest";

const hook = vi.hoisted(() => ({ target: "", lstatCall: 0, onLstat: new Map<number, () => void>() }));

function beforeLstat(path: unknown): void {
	if (String(path) !== hook.target) return;
	hook.lstatCall += 1;
	hook.onLstat.get(hook.lstatCall)?.();
}

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
			beforeLstat(args[0]);
			return actual.lstatSync(...args);
		}) as typeof actual.lstatSync,
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: ((...args: Parameters<typeof actual.lstat>) => {
			beforeLstat(args[0]);
			return actual.lstat(...args);
		}) as typeof actual.lstat,
	};
});

import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as access from "../../../src/core/skill-access.ts";

const variants = [
	["readSkillFileChecked", access.readSkillFileChecked],
	["readSkillFileCheckedSync", access.readSkillFileCheckedSync],
] as const;

let root: string;
let skill: string;
let provenance: access.SkillProvenance;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-4035-skill-io-")));
	const project = join(root, "project");
	mkdirSync(join(project, ".git"), { recursive: true });
	mkdirSync(join(project, ".senpi", "skills", "carrier"), { recursive: true });
	skill = join(project, ".senpi", "skills", "carrier", "SKILL.md");
	writeFileSync(skill, "SYNTHETIC_PROJECT_BODY");
	provenance = { kind: "project-auto", selectedRoot: join(project, ".senpi", "skills"), projectRoot: project };
	hook.target = "";
	hook.lstatCall = 0;
	hook.onLstat.clear();
});

afterEach(() => {
	hook.onLstat.clear();
	rmSync(root, { recursive: true, force: true });
});

async function loadError(read: (typeof variants)[number][1]): Promise<unknown> {
	try {
		await read(skill, provenance);
	} catch (error) {
		return error;
	}
	throw new Error("the read succeeded");
}

function expectLoadError(error: unknown, code: string): void {
	expect(error).toBeInstanceOf(access.SkillFileLoadError);
	expect(error).not.toBeInstanceOf(access.BlockedSkillLinkError);
	expect(error).toMatchObject({ code, path: skill });
	expect(error).toHaveProperty("message", expect.stringContaining(code));
}

describe.each(variants)("%s", (_name, read) => {
	it("a link to a missing file inside the project is a load error (realpath ENOENT)", async () => {
		unlinkSync(skill);
		symlinkSync(join(root, "project", "missing.md"), skill);
		expectLoadError(await loadError(read), "ENOENT");
	});

	it("a file removed before its identity is pinned is a load error (lstat ENOENT)", async () => {
		hook.target = skill;
		hook.onLstat.set(1, () => unlinkSync(skill));
		expectLoadError(await loadError(read), "ENOENT");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an unreadable file is a load error (open EACCES)",
		async () => {
			chmodSync(skill, 0o000);
			expectLoadError(await loadError(read), "EACCES");
		},
	);

	it("a file that disappears between the open and the link re-check is a load error", async () => {
		hook.target = skill;
		hook.onLstat.set(2, () => unlinkSync(skill));
		expectLoadError(await loadError(read), "ENOENT");
	});

	it("a link out of the project is still a blocked skill link", async () => {
		const outside = join(root, "outside.md");
		writeFileSync(outside, "SYNTHETIC_OUTSIDE_BODY");
		unlinkSync(skill);
		symlinkSync(outside, skill);
		expect(await loadError(read)).toBeInstanceOf(access.BlockedSkillLinkError);
	});
});
