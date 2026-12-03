// Shared fixtures of the native prebuild staging tests: they run the real workflow shell of the producer
// (native-prebuilds.yml "Stage artifact") and the publish-only consumer steps (publish-npm.yml) against fake addons.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTargets } from "./native-prebuild-key.mjs";
import { parseNpmPackJson } from "./npm-pack-json.mjs";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const producerWorkflow = readFileSync(join(repoRoot, ".github/workflows/native-prebuilds.yml"), "utf8");
export const consumerWorkflow = readFileSync(join(repoRoot, ".github/workflows/publish-npm.yml"), "utf8");

// The `run: |` block of the named step, dedented. Reading it from the workflow text keeps
// the test bound to the shell that Actions executes instead of a copy that can drift.
export function stepRunBlock(workflow, stepName) {
	const lines = workflow.split("\n");
	const nameIndex = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
	assert.notEqual(nameIndex, -1, `workflow step "${stepName}" not found`);
	const runIndex = lines.findIndex((line, index) => index > nameIndex && line.trim() === "run: |");
	assert.notEqual(runIndex, -1, `workflow step "${stepName}" has no run: | block`);
	const nextStep = lines.findIndex((line, index) => index > nameIndex && index !== nameIndex && line.trim().startsWith("- name: "));
	assert.ok(nextStep === -1 || runIndex < nextStep, `workflow step "${stepName}" run block belongs to another step`);
	const keyIndent = lines[runIndex].match(/^\s*/)[0].length;
	const body = [];
	for (let index = runIndex + 1; index < lines.length; index++) {
		const line = lines[index];
		if (line.trim() === "") {
			body.push("");
			continue;
		}
		if (line.match(/^\s*/)[0].length <= keyIndent) break;
		body.push(line);
	}
	const indent = Math.min(...body.filter((line) => line.trim() !== "").map((line) => line.match(/^\s*/)[0].length));
	return body.map((line) => line.slice(indent)).join("\n");
}

export function runBash(script, { cwd, env }) {
	const result = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
	assert.equal(result.error, undefined, `bash is required to run the workflow step: ${result.error?.message}`);
	return result;
}

// One matrix row, as native-prebuilds.yml exposes it to the Stage artifact step.
export const targets = [
	{ host: "linux-x64", platform: "linux", arch: "x64", napi: "x86_64-unknown-linux-gnu.2.17", rust: "x86_64-unknown-linux-gnu", built: "linux-x64-gnu" },
	{ host: "darwin-arm64", platform: "darwin", arch: "arm64", napi: "aarch64-apple-darwin", rust: "aarch64-apple-darwin", built: "darwin-arm64" },
];

export const windowsTargets = [
	{ host: "win32-x64", platform: "win32", arch: "x64", napi: "x86_64-pc-windows-msvc", rust: "x86_64-pc-windows-msvc", built: "win32-x64-msvc" },
	{ host: "win32-arm64", platform: "win32", arch: "arm64", napi: "aarch64-pc-windows-msvc", rust: "aarch64-pc-windows-msvc", built: "win32-arm64-msvc" },
];

// Every row of native-prebuild-targets.json, shaped like `targets`; `built` is the napi tag the build names its addons with.
export const releaseTargets = loadTargets(repoRoot).map((row) => {
	const host = `${row.node_platform}-${row.node_arch}`;
	const built = row.rust_target.includes("linux") ? `${host}-gnu` : row.node_platform === "win32" ? `${host}-msvc` : host;
	return { row, host, platform: row.node_platform, arch: row.node_arch, napi: row.napi_target, rust: row.rust_target, built };
});

export const ptyBytes = (host) => Buffer.from(`senpi_pty addon bytes for ${host}\n`);
export const grepBytes = (host) => Buffer.from(`senpi_grep addon bytes for ${host}\n`);
export const secretBytes = (host) => Buffer.from(`senpi_socket_secret addon bytes for ${host}\n`);

// Runs the producer's Stage artifact step for one matrix row against a napi output dir that
// holds BOTH addons with distinct bytes, and returns the staged artifact directory.
export function stageArtifact(root, target, producerScript = stepRunBlock(producerWorkflow, "Stage artifact")) {
	const runnerTemp = join(root, "runner", target.host);
	const outputDir = join(runnerTemp, "native-prebuild-output", target.built);
	mkdirSync(outputDir, { recursive: true });
	// napi writes the grep addon first in sort order, which is what made an index-based copy wrong.
	writeFileSync(join(outputDir, `senpi_grep.${target.built}.node`), grepBytes(target.host));
	writeFileSync(join(outputDir, `senpi_pty.${target.built}.node`), ptyBytes(target.host));
	if (target.platform === "win32" && target.withSecret !== false) {
		writeFileSync(join(outputDir, `senpi_socket_secret.${target.built}.node`), secretBytes(target.host));
	}
	const script = producerScript.replaceAll("${{ matrix.artifact }}", `native-prebuild-${target.host}`);
	const result = runBash(script, {
		cwd: root,
		env: {
			RUNNER_TEMP: runnerTemp,
			NODE_PLATFORM: target.platform,
			NODE_ARCH: target.arch,
			NAPI_TARGET: target.napi,
			RUST_TARGET: target.rust,
		},
	});
	return { result, artifactDir: join(runnerTemp, "native-prebuild-artifact") };
}

// Mirrors actions/download-artifact with `pattern: native-prebuild-*` and `merge-multiple: true`:
// every artifact's content lands in one directory.
export function mergeArtifacts(artifactDirs, destination) {
	mkdirSync(destination, { recursive: true });
	for (const artifactDir of artifactDirs) {
		cpSync(artifactDir, destination, { recursive: true });
	}
}

// The publish step runs scripts/copy-native-pty-prebuilds.mjs from the checkout, which reads the target table.
export function writeStagingScripts(checkout) {
	mkdirSync(join(checkout, "scripts"), { recursive: true });
	for (const script of ["copy-native-pty-prebuilds.mjs", "native-prebuild-key.mjs", "native-prebuild-targets.json"]) {
		cpSync(join(repoRoot, "scripts", script), join(checkout, "scripts", script));
	}
}

export function writePtyPackageFixture(packageDir) {
	mkdirSync(join(packageDir, "dist"), { recursive: true });
	mkdirSync(join(packageDir, "native"), { recursive: true });
	writeFileSync(
		join(packageDir, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-pty", version: "0.0.0", files: ["dist", "native"] }),
	);
	writeFileSync(join(packageDir, "dist/index.js"), "export {};\n");
	writeFileSync(join(packageDir, "native/index.js"), "export {};\n");
}

// A coding-agent package whose `files` list is the real one (plus the `vendor` entry stagePublishManifest appends at
// publish time), so npm decides what ships exactly as it does for the release tarball.
export function writeCodingAgentPackageFixture(packageDir) {
	const { files } = JSON.parse(readFileSync(join(repoRoot, "packages/coding-agent/package.json"), "utf8"));
	const manifest = { name: "@code-yeongyu/senpi", version: "0.0.0", files: [...files, "vendor"] };
	const shipped = ["dist/bundle/cli.js", "vendor/pi-client/index.js", "vendor/pi-client/index.d.ts", "vendor/pi-protocol/index.js", "vendor/pi-protocol/index.d.ts"];
	shipped.push("vendor/senpi-machine-ops/index.js", "vendor/senpi-machine-ops/index.d.ts", "vendor/senpi-machine-ops/process/in-process-holder.js");
	for (const path of shipped) {
		mkdirSync(dirname(join(packageDir, path)), { recursive: true });
		writeFileSync(join(packageDir, path), "export {};\n");
	}
	writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest));
	return manifest;
}

export function packedFiles(packageDir) {
	const result = spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { cwd: packageDir, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return parseNpmPackJson(result.stdout)[0];
}

export const packedPathSet = (packed) => new Set(packed.files.map((file) => file.path.replace(/^package\//, "")));
