#!/usr/bin/env node

// Release contract: npm-dist-tag.yml moves one dist-tag of the whole publish set (`latest` for a rollback) and reads it
// back. These cases run scripts/npm-dist-tag.mjs against a fake registry (npm) and a fake role API (gh) on PATH.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { registryPackageNames } from "./registry-packages.mjs";

const SCRIPT = fileURLToPath(new URL("./npm-dist-tag.mjs", import.meta.url));
const PACKAGES = [...registryPackageNames.values()];
const posixOnly = { skip: process.platform === "win32" && "the fake npm and gh are bash scripts" };

const root = mkdtempSync(join(tmpdir(), "npm-dist-tag-"));
after(() => rmSync(root, { recursive: true, force: true }));

// `published` lists "<pkg>@<version>" lines, `tags` lists "<pkg> <tag> <version>" lines, `deprecated` collects
// "<pkg>@<version>" lines; a package named in `sticky` accepts dist-tag writes but keeps serving its old tag.
const FAKE_NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$FAKE/calls"
case "$1" in
  view)
    if [ "$3" = version ]; then grep -qxF "$2" "$FAKE/published" && echo "\${2##*@}"; exit 0; fi
    awk -v p="$2" -v t="\${3#dist-tags.}" '$1==p && $2==t {print $3}' "$FAKE/tags"; exit 0 ;;
  dist-tag)
    pkg="\${3%@*}"; ver="\${3##*@}"
    grep -qxF "$pkg" "$FAKE/sticky" && exit 0
    awk -v p="$pkg" -v t="$4" '!($1==p && $2==t)' "$FAKE/tags" > "$FAKE/tags.new"
    echo "$pkg $4 $ver" >> "$FAKE/tags.new"; mv "$FAKE/tags.new" "$FAKE/tags"; exit 0 ;;
  deprecate) echo "$2" >> "$FAKE/deprecated"; exit 0 ;;
esac
exit 1
`;
const FAKE_GH = `#!/usr/bin/env bash
login="\${2#*/collaborators/}"; login="\${login%/permission}"
for entry in $ROLES; do [ "\${entry%%=*}" = "$login" ] && { echo "\${entry#*=}"; exit 0; }; done
echo none
`;

let caseNumber = 0;
function run(env, registry = {}) {
	const dir = join(root, `case-${++caseNumber}`);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	for (const [name, body] of [["npm", FAKE_NPM], ["gh", FAKE_GH]]) {
		writeFileSync(join(bin, name), body);
		chmodSync(join(bin, name), 0o755);
	}
	const published = registry.published ?? PACKAGES.flatMap((pkg) => [`${pkg}@2026.11.29-4`, `${pkg}@2026.11.30`]);
	writeFileSync(join(dir, "published"), `${published.join("\n")}\n`);
	writeFileSync(join(dir, "tags"), `${PACKAGES.map((pkg) => `${pkg} latest 2026.11.30`).join("\n")}\n`);
	writeFileSync(join(dir, "sticky"), `${(registry.sticky ?? []).join("\n")}\n`);
	for (const name of ["calls", "deprecated", "summary"]) writeFileSync(join(dir, name), "");
	const result = spawnSync(process.execPath, [SCRIPT], {
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			FAKE: dir,
			GITHUB_STEP_SUMMARY: join(dir, "summary"),
			READBACK_DELAYS: "0 0",
			ROLES: "owner=admin",
			ACTOR: "owner",
			TRIGGERING_ACTOR: "owner",
			REF: "refs/heads/main",
			NODE_AUTH_TOKEN: "fake-token",
			...env,
		},
	});
	const text = (name) => readFileSync(join(dir, name), "utf8");
	return {
		status: result.status,
		log: result.stdout + result.stderr,
		moves: text("calls").split("\n").filter((call) => call.startsWith("npm dist-tag add")),
		tags: text("tags"),
		deprecated: text("deprecated").split("\n").filter(Boolean),
		summary: text("summary"),
	};
}

const rollback = { VERSION: "2026.11.29-4", DIST_TAG: "latest", CONFIRM: "2026.11.29-4", REASON: "2026.11.30 reload loop" };

describe("npm dist-tag latest rollback", () => {
	it("moves every package, the senpi CLI last, and reads every tag back", posixOnly, () => {
		const r = run(rollback);
		assert.equal(r.status, 0, r.log);
		for (const pkg of PACKAGES) assert.match(r.tags, new RegExp(`^${pkg} latest 2026\\.11\\.29-4$`, "m"));
		assert.equal(r.moves.at(-1), "npm dist-tag add @code-yeongyu/senpi@2026.11.29-4 latest");
		assert.deepEqual(r.deprecated, []);
		assert.match(r.summary, /\| `@code-yeongyu\/senpi` \| `2026\.11\.30` \| `2026\.11\.29-4` \| ok \|/);
		assert.match(r.summary, /2026\.11\.30 reload loop/);
	});

	it("deprecates the version latest pointed at before when asked", posixOnly, () => {
		const r = run({ ...rollback, DEPRECATE_PREVIOUS: "true" });
		assert.equal(r.status, 0, r.log);
		assert.deepEqual(r.deprecated, PACKAGES.map((pkg) => `${pkg}@2026.11.30`));
	});

	it("refuses without confirm, a reason, the main ref or a maintainer, before any move", posixOnly, () => {
		const refusals = [
			[{ CONFIRM: "" }, /confirm=2026\.11\.29-4/],
			[{ REASON: " " }, /needs a reason/],
			[{ REF: "refs/heads/feature" }, /--ref main/],
			[{ ROLES: "owner=write" }, /only admin or maintain may move latest/],
			[{ VERSION: "5.1.88", CONFIRM: "5.1.88" }, /senpi CalVer/],
		];
		for (const [override, message] of refusals) {
			const r = run({ ...rollback, ...override });
			assert.equal(r.status, 1, r.log);
			assert.match(r.log, message);
			assert.deepEqual(r.moves, []);
			assert.match(r.summary, /failed in validate/);
		}
	});

	it("refuses a version one package never published, before any move", posixOnly, () => {
		const published = PACKAGES.flatMap((pkg) => [`${pkg}@2026.11.30`, ...(pkg.endsWith("-tui") ? [] : [`${pkg}@2026.11.29-4`])]);
		const r = run(rollback, { published });
		assert.equal(r.status, 1, r.log);
		assert.match(r.log, /@code-yeongyu\/senpi-tui@2026\.11\.29-4/);
		assert.deepEqual(r.moves, []);
	});

	it("names the missing NPM_TOKEN secret and moves nothing", posixOnly, () => {
		const r = run({ ...rollback, NODE_AUTH_TOKEN: "" });
		assert.equal(r.status, 1, r.log);
		assert.match(r.log, /NPM_TOKEN repository secret/);
		assert.deepEqual(r.moves, []);
	});

	it("dry run plans without a token and moves nothing", posixOnly, () => {
		const r = run({ ...rollback, DRY_RUN: "true", NODE_AUTH_TOKEN: "" });
		assert.equal(r.status, 0, r.log);
		assert.deepEqual(r.moves, []);
		assert.match(r.summary, /\| `@code-yeongyu\/senpi` \| `2026\.11\.30` \| `2026\.11\.29-4` \| planned \|/);
	});

	it("fails naming the package whose tag does not read back, and deprecates nothing", posixOnly, () => {
		const r = run({ ...rollback, DEPRECATE_PREVIOUS: "true" }, { sticky: ["@code-yeongyu/senpi-ai"] });
		assert.equal(r.status, 1, r.log);
		assert.match(r.log, /@code-yeongyu\/senpi-ai latest=2026\.11\.30 \(want 2026\.11\.29-4\)/);
		assert.match(r.summary, /failed in read-back/);
		assert.deepEqual(r.deprecated, []);
	});
});

describe("npm dist-tag other tags", () => {
	it("moves a non-latest tag without confirm or a maintainer role", posixOnly, () => {
		const r = run({ VERSION: "2026.11.30", DIST_TAG: "next", ROLES: "owner=write" });
		assert.equal(r.status, 0, r.log);
		for (const pkg of PACKAGES) assert.match(r.tags, new RegExp(`^${pkg} next 2026\\.11\\.30$`, "m"));
	});
});
