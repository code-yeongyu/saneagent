#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { describe, it } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/build-binaries.yml", import.meta.url), "utf8");
const buildScriptUrl = new URL("./build-binaries.sh", import.meta.url);
const buildScript = readFileSync(buildScriptUrl, "utf8");
const codingAgentPackage = JSON.parse(
	readFileSync(new URL("../packages/coding-agent/package.json", import.meta.url), "utf8"),
);

describe("binary release workflow", () => {
	it("pins a stable Bun release with downloadable cross-compile executables", () => {
		assert.match(workflow, /bun-version:\s*['"]1\.4\.4['"]/);
		assert.doesNotMatch(workflow, /bun-version:\s*canary/);
	});

	// A source commit cut before senpi#7902 has neither the staging script nor build-binaries.sh --native-prebuilds,
	// so exactly one of the two build steps runs, chosen by whether the checked-out commit has the script.
	it("builds a source commit cut before senpi#7902 with that commit's own build-binaries.sh", () => {
		const step = (name) => workflow.match(new RegExp(`- name: ${name.replace(/[()]/g, "\\$&")}\\n(\\s+if: [^\\n]+)\\n\\s+run: (\\|\\n[\\s\\S]*?|[^\\n]+)(?=\\n\\n|\\n\\s+- name:)`));
		const current = step("Build binaries");
		const legacy = step("Build binaries (source commit before senpi#7902)");
		assert.ok(current && legacy, "expected both build steps");
		assert.equal(current[1].trim(), "if: hashFiles('scripts/copy-native-pty-prebuilds.mjs') != ''");
		assert.equal(legacy[1].trim(), "if: hashFiles('scripts/copy-native-pty-prebuilds.mjs') == ''");
		assert.match(current[2], /\.\/scripts\/build-binaries\.sh --native-prebuilds /);
		assert.match(legacy[2], /^\s*\.\/scripts\/build-binaries\.sh$/m);
		assert.doesNotMatch(legacy[2], /--native-prebuilds/);
		assert.match(legacy[2], /is absent at this source commit/);
	});

	it("keeps recovery source refs separate from the published release tag", () => {
		assert.match(workflow, /RELEASE_TAG:\s*\$\{\{ github\.event\.inputs\.tag \|\| github\.ref_name \}\}/);
		assert.match(
			workflow,
			/SOURCE_REF:\s*\$\{\{ github\.event\.inputs\.source_ref \|\| github\.event\.inputs\.tag \|\| github\.ref_name \}\}/,
		);
	});

	it("runs compile-asset preparation and the standalone smoke from an executable release driver", () => {
		if (process.platform !== "win32") {
			assert.notEqual(statSync(buildScriptUrl).mode & 0o111, 0);
		}
		assert.match(buildScript, /node scripts\/prepare-bun-compile-assets\.mjs/);
		assert.match(buildScript, /smoke-standalone-binary\.mjs/);
	});

	it("keeps the package binary build aligned with release packaging", () => {
		const binaryBuild = codingAgentPackage.scripts["build:binary"];
		assert.match(binaryBuild, /npm --prefix \.\.\/pty run build/);
		assert.match(binaryBuild, /node \.\.\/\.\.\/scripts\/prepare-bun-compile-assets\.mjs/);
	});

	it("stages the codemode sidecar before executing the release smoke", () => {
		// Given: the release driver's executable Node script invocations.
		const scripts = [...buildScript.matchAll(/^\s*node\s+"?([^"\s]+\.mjs)"?/gm)].map((match) => basename(match[1]));
		// When: selecting the staging and smoke commands in execution order.
		const codemodePipeline = scripts.filter((script) =>
			["copy-codemode-sidecar.mjs", "smoke-standalone-binary.mjs"].includes(script),
		);
		// Then: the payload exists before smoke. The CI release-graph gate checks bundle bytes.
		assert.deepEqual(codemodePipeline, ["copy-codemode-sidecar.mjs", "smoke-standalone-binary.mjs"]);
		assert.match(codingAgentPackage.scripts["copy-binary-assets"], /copy-codemode-sidecar\.mjs dist/);
	});
});
