// #4035 item 3: a project skill file that is missing or unreadable fails closed with a plain load error naming the
// path and the errno; only a real escape (or a changed file identity) is a blocked skill link. The races between the
// checks live in 3796-skill-read-swap.test.ts, which owns the fs hooks.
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
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

async function readError(read: (typeof variants)[number][1]): Promise<unknown> {
	try {
		await read(skill, provenance);
	} catch (error) {
		return error;
	}
	throw new Error("the read succeeded");
}

describe.each(variants)("%s", (_name, read) => {
	it("a link to a missing file inside the project is a load error (realpath ENOENT)", async () => {
		unlinkSync(skill);
		symlinkSync(join(root, "project", "missing.md"), skill);
		const error = await readError(read);
		expect(error).toBeInstanceOf(access.SkillFileLoadError);
		expect(error).toMatchObject({ code: "ENOENT", path: skill });
		expect(error).toHaveProperty("message", expect.stringContaining("ENOENT"));
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an unreadable file is a load error (open EACCES)",
		async () => {
			chmodSync(skill, 0o000);
			const error = await readError(read);
			expect(error).toBeInstanceOf(access.SkillFileLoadError);
			expect(error).toMatchObject({ code: "EACCES", path: skill });
		},
	);

	it("a link out of the project is still a blocked skill link", async () => {
		const outside = join(root, "outside.md");
		writeFileSync(outside, "SYNTHETIC_OUTSIDE_BODY");
		unlinkSync(skill);
		symlinkSync(outside, skill);
		const error = await readError(read);
		expect(error).toBeInstanceOf(access.BlockedSkillLinkError);
		expect(error).not.toBeInstanceOf(access.SkillFileLoadError);
	});
});
