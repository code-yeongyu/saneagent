// senpi#3513: the release built the native grep addon for every target, yet no published senpi tarball carried it, so
// every installed grep ran the rg fallback. These tests run the real producer and publish-only shell end to end.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	consumerWorkflow,
	grepBytes,
	mergeArtifacts,
	packedFiles,
	packedPathSet,
	releaseTargets,
	runBash,
	stageArtifact,
	stepRunBlock,
	writeCodingAgentPackageFixture,
} from "./native-prebuild-staging.test-support.mjs";
import { assertSenpiPackedWorkspaceFiles, nativePrebuildFile } from "./senpi-publish-pack-checks.mjs";

const GREP_STAGE_STEP = "Stage grep prebuilds into the coding-agent package";
// What publish-npm.yml passes to --require-native-prebuilds: every row but the best-effort win32-arm64 build.
const REQUIRED_TARGETS = releaseTargets.filter((target) => !target.row.best_effort).map((target) => target.host);
// Where native-loader.ts getNativeGrepCandidatePaths probes first: <package>/native/prebuilds/<host>/senpi_grep.<host>.node.
const grepPath = (host) => nativePrebuildFile(host, "@code-yeongyu/senpi");

// Producer rows -> merged download -> the publish-only grep staging step (unless skipped) -> the coding-agent package.
function publishOnlyCheckout(root, { rows = releaseTargets, stageGrep = true } = {}) {
	const artifactDirs = rows.map((target) => {
		const { result, artifactDir } = stageArtifact(root, target);
		assert.equal(result.status, 0, `${target.host}: ${result.stderr}`);
		return artifactDir;
	});
	const checkout = join(root, "checkout");
	const packageDir = join(checkout, "packages/coding-agent");
	const manifest = writeCodingAgentPackageFixture(packageDir);
	mergeArtifacts(artifactDirs, join(checkout, "packages/pty/.native-prebuild-artifacts"));
	if (stageGrep) {
		const consumer = runBash(stepRunBlock(consumerWorkflow, GREP_STAGE_STEP), { cwd: checkout, env: {} });
		assert.equal(consumer.status, 0, consumer.stderr);
	}
	return { packageDir, manifest };
}

function withRoot(prefix, body) {
	const root = mkdtempSync(join(tmpdir(), prefix));
	try {
		body(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("native grep prebuild staging into the published senpi package (senpi#3513)", () => {
	it("ships every built target's grep addon where the grep loader probes, and the publish pack check accepts it", () => {
		withRoot("senpi-grep-staging-", (root) => {
			const { packageDir, manifest } = publishOnlyCheckout(root);

			const packed = packedFiles(packageDir);
			const paths = packedPathSet(packed);

			assert.deepEqual(REQUIRED_TARGETS, ["win32-x64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"]);
			for (const { host } of releaseTargets) {
				assert.ok(paths.has(grepPath(host)), `${host}: grep prebuild missing from the tarball`);
				assert.deepEqual(readFileSync(join(packageDir, grepPath(host))), grepBytes(host), `${host}: wrong addon bytes`);
			}
			const leaked = [...paths].filter((path) => path.startsWith("native/prebuilds/") && !/\/senpi_grep\.[^/]+\.node$/.test(path));
			assert.deepEqual(leaked, [], "only grep addons may ship under native/prebuilds");
			assert.doesNotThrow(() => assertSenpiPackedWorkspaceFiles(packed, manifest, { requiredNativePrebuildTargets: REQUIRED_TARGETS }));
		});
	});

	it("fails the publish, naming each missing file, when the grep staging step did not run", () => {
		withRoot("senpi-grep-staging-skipped-", (root) => {
			const { packageDir, manifest } = publishOnlyCheckout(root, { stageGrep: false });
			assert.ok(!existsSync(join(packageDir, "native/prebuilds")), "fixture must start without staged grep prebuilds");

			const packed = packedFiles(packageDir);

			assert.throws(
				() => assertSenpiPackedWorkspaceFiles(packed, manifest, { requiredNativePrebuildTargets: REQUIRED_TARGETS }),
				(error) => REQUIRED_TARGETS.every((host) => error.message.includes(grepPath(host))),
			);
			// A pack that requires no target (a local or dry pack without CI artifacts) is not blocked.
			assert.doesNotThrow(() => assertSenpiPackedWorkspaceFiles(packed, manifest));
		});
	});

	it("fails the publish when one required target's build is missing, and ships without the best-effort row", () => {
		withRoot("senpi-grep-staging-partial-", (root) => {
			const rows = releaseTargets.filter((target) => target.host !== "darwin-arm64" && target.host !== "win32-arm64");
			const { packageDir, manifest } = publishOnlyCheckout(root, { rows });

			const packed = packedFiles(packageDir);

			assert.throws(
				() => assertSenpiPackedWorkspaceFiles(packed, manifest, { requiredNativePrebuildTargets: REQUIRED_TARGETS }),
				/missing native grep prebuilds: native\/prebuilds\/darwin-arm64\/senpi_grep\.darwin-arm64\.node\./,
			);
			const required = REQUIRED_TARGETS.filter((host) => host !== "darwin-arm64");
			assert.doesNotThrow(() => assertSenpiPackedWorkspaceFiles(packed, manifest, { requiredNativePrebuildTargets: required }));
			assert.throws(
				() => assertSenpiPackedWorkspaceFiles(packed, manifest, { requiredNativePrebuildTargets: ["sunos-x64"] }),
				/Unsupported native prebuild target: sunos-x64/,
			);
		});
	});
});
