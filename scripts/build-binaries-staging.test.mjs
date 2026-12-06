import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";

const PTY = "native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node";
const GREP = "native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node";
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// Runs the release driver's real staging block for darwin-arm64 against a filesystem fixture. The fixture always
// carries a checked-in packages/pty prebuild whose bytes differ from the CI artifact's, so a staging block that
// reads it is caught.
function stage({ artifactPty, artifactGrep = "ci-built grep addon" }) {
	const root = mkdtempSync(join(tmpdir(), "senpi-release-staging-"));
	const agent = join(root, "packages/coding-agent");
	function file(path, content) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	file("packages/coding-agent/package.json", JSON.stringify({ name: "release-fixture", version: "1.0.0" }));
	for (const path of [
		"packages/coding-agent/README.md", "packages/coding-agent/CHANGELOG.md",
		"packages/coding-agent/dist/modes/interactive/theme/theme.json",
		"packages/coding-agent/dist/modes/interactive/assets/icon.png",
		"packages/coding-agent/dist/core/export-html/template.html",
		"packages/coding-agent/dist/core/extensions/builtin/imagegen/skill/SKILL.md",
		"packages/coding-agent/docs/doc.md", "packages/coding-agent/examples/example.js",
		"node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm",
		"packages/tui/native/darwin/prebuilds/darwin-arm64/helper",
	]) {
		file(path, "fixture");
	}
	file(`packages/pty/${PTY}`, "checked-in pty addon");
	if (artifactPty !== undefined) file(`artifacts/${PTY}`, artifactPty);
	if (artifactGrep !== null) file(`artifacts/${GREP}`, artifactGrep);
	file("packages/senpi-codemode/package.json", JSON.stringify({
		name: "@code-yeongyu/senpi-codemode", files: ["index.js"], dependencies: { payload: "1.0.0" },
	}));
	file("packages/senpi-codemode/index.js", "module.exports = require('payload');");
	file("node_modules/payload/package.json", JSON.stringify({ name: "payload", version: "1.0.0" }));
	file("node_modules/payload/index.js", "module.exports = 'loaded payload';");
	for (const script of ["copy-codemode-sidecar.mjs", "copy-native-pty-prebuilds.mjs", "native-prebuild-key.mjs", "native-prebuild-targets.json"]) {
		file(`scripts/${script}`, readFileSync(resolve("scripts", script)));
	}
	// The copier's real inputs from the checkout: the loader's table and the table it spreads in (senpi#7657).
	for (const input of ["loader.ts", "senpi-subpath-modules.ts"]) {
		const path = `packages/coding-agent/src/core/extensions/${input}`;
		file(path, readFileSync(resolve(path), "utf8"));
	}
	const driver = readFileSync(resolve("scripts/build-binaries.sh"), "utf8");
	const start = driver.indexOf("# Copy shared files");
	const end = driver.indexOf("# Create archives");
	assert.ok(start !== -1 && end > start, "build-binaries.sh staging markers moved");
	const staging = driver.slice(start, end);
	const copier = staging.indexOf("node \"../../scripts/copy-codemode-sidecar.mjs\" \"$OUTPUT_DIR/$platform\"");
	assert.ok(copier !== -1, "staging block no longer runs the codemode sidecar copier");
	assert.ok(copier < staging.indexOf("cp package.json \"$OUTPUT_DIR/$platform/\""), "package.json is copied before the sidecar");
	mkdirSync(join(root, "release/darwin-arm64"), { recursive: true });
	const posix = (path) => path.replaceAll("\\", "/");
	const result = spawnSync("bash", [
		"-c", `set -euo pipefail\nOUTPUT_DIR="$1"\nNATIVE_PREBUILDS="$2"\nPLATFORMS=(darwin-arm64)\n${staging}`,
		"staging", posix(join(root, "release")), posix(join(root, "artifacts")),
	], { cwd: agent, encoding: "utf8", env: { ...process.env, SENPI_SIDECAR_EXCLUDE: "" } });
	assert.equal(result.error, undefined, `bash is required to run the release staging block: ${result.error?.message}`);
	return { root, result, output: join(root, "release/darwin-arm64") };
}

it("stages a usable release closure before adding the archive package manifest", () => {
	// Given / When: the exact release staging commands run without compiling a binary.
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		// Then the archive manifest exists and the closure runs without its source install.
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(readFileSync(join(output, "package.json"))).name, "release-fixture");
		// senpi#3799: the compiled binary must ship the imagegen skill as a real file beside the
		// executable, never only inside Bun's embedded filesystem.
		assert.ok(existsSync(join(output, "skill", "SKILL.md")), "release staging must ship the imagegen skill beside the binary");
		rmSync(join(root, "node_modules"), { recursive: true });
		rmSync(join(root, "packages/senpi-codemode"), { recursive: true });
		assert.equal(createRequire(join(output, "entry.js"))("@code-yeongyu/senpi-codemode"), "loaded payload");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// senpi#7902: the archive shipped the checked-in darwin-arm64 PTY addon while npm shipped the CI-built one.
it("ships the CI artifact's PTY addon bytes, not the checked-in prebuild, and prints their sha256", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const artifactSha = sha256(join(root, "artifacts", PTY));
		assert.notEqual(artifactSha, sha256(join(root, "packages/pty", PTY)));
		assert.equal(sha256(join(output, PTY)), artifactSha);
		assert.match(result.stdout, new RegExp(`native PTY darwin-arm64: sha256 ${artifactSha} `));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("--verify rejects an archive PTY addon whose bytes differ from the CI artifact", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const verify = () => spawnSync(process.execPath, [
			join(root, "scripts/copy-native-pty-prebuilds.mjs"), "--verify",
			"--artifacts", join(root, "artifacts"), "--dest", output, "--targets", "darwin-arm64",
		], { encoding: "utf8" });
		assert.equal(verify().status, 0);
		writeFileSync(join(output, PTY), "checked-in pty addon");
		const tampered = verify();
		assert.notEqual(tampered.status, 0);
		assert.match(tampered.stderr, /does not match the native-prebuild-darwin-arm64 artifact's/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("fails the staging, rather than shipping the checked-in prebuild, when the CI artifact is missing", () => {
	const { root, result, output } = stage({ artifactPty: undefined });
	try {
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing CI-built native PTY prebuild for darwin-arm64: .*native-prebuild-darwin-arm64 artifact/);
		assert.equal(existsSync(join(output, PTY)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// senpi#3527: the archive shipped no native grep addon, so a standalone binary's grep always ran the rg fallback.
it("ships the CI artifact's grep addon where the grep loader probes beside the executable", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const artifactSha = sha256(join(root, "artifacts", GREP));
		assert.equal(sha256(join(output, GREP)), artifactSha);
		assert.match(result.stdout, new RegExp(`native grep darwin-arm64: sha256 ${artifactSha} `));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("fails the staging when the CI artifact has no grep addon for a required target", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon", artifactGrep: null });
	try {
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing CI-built native grep prebuild for darwin-arm64: .*native-prebuild-darwin-arm64 artifact/);
		assert.equal(existsSync(join(output, GREP)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
