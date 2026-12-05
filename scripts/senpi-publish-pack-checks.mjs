import { ownedRegistryAliases } from "./prepare-senpi-publish-manifest.mjs";
import { isUnpublishedForkPackage } from "./registry-packages.mjs";

const SUPPORTED_NATIVE_PREBUILD_TARGETS = [
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-arm64",
	"win32-x64",
];

export function nativePrebuildTarget(platform = process.platform, arch = process.arch) {
	const target = `${platform}-${arch}`;
	if (!SUPPORTED_NATIVE_PREBUILD_TARGETS.includes(target)) {
		throw new Error(`Unsupported native prebuild target: ${target}`);
	}
	return target;
}

// Each native workspace vendors its host prebuild under its own file name.
const NATIVE_PREBUILD_FILE_NAMES = new Map([
	["@earendil-works/pi-pty", (target) => `senpi_pty.${target}.node`],
	// The grep tool's native engine; without it every grep runs the rg fallback (senpi#3513).
	["@code-yeongyu/senpi", (target) => `senpi_grep.${target}.node`],
]);

function assertSupportedTargets(targets) {
	for (const target of targets) {
		if (!SUPPORTED_NATIVE_PREBUILD_TARGETS.includes(target)) {
			throw new Error(`Unsupported native prebuild target: ${target}`);
		}
	}
}

export function nativePrebuildFile(target, packageName) {
	const fileName = NATIVE_PREBUILD_FILE_NAMES.get(packageName);
	if (!fileName) {
		throw new Error(`No native prebuild file pattern for ${packageName}`);
	}
	return `native/prebuilds/${target}/${fileName(target)}`;
}

// Loader-visible files every published fork workspace must carry, keyed by source package
// name. senpi resolves these packages from the registry, so each one's own tarball is the
// copy the runtime loads.
const publishedWorkspaceRequiredFiles = new Map([
	// The agent-core dist reaches its own tree-sitter grammars through compile-time
	// `type: "file"` imports; a tarball without `assets/` breaks `bun build --compile`
	// for every consumer (issue #1800).
	[
		"@earendil-works/pi-agent-core",
		["package.json", "dist/index.js", "assets/tree-sitter/javascript.wasm", "assets/tree-sitter/web-tree-sitter.wasm"],
	],
	["@earendil-works/pi-ai", ["package.json", "dist/index.js"]],
	["@earendil-works/pi-pty", ["package.json", "dist/index.js", "native/index.js"]],
	["@earendil-works/pi-tui", ["package.json", "dist/index.js"]],
	["@earendil-works/pi-telemetry", ["package.json", "dist/index.js"]],
	["@earendil-works/pi-realm-registry", ["package.json", "dist/index.js"]],
	[
		"@code-yeongyu/senpi-codemode",
		["package.json", "src/index.ts", "src/kernels/py/prelude.py", "README.md", "CHANGELOG.md", "LICENSE"],
	],
]);

function publishedWorkspacePackageChecks() {
	const nativeTargets = [nativePrebuildTarget()];
	return [...publishedWorkspaceRequiredFiles].map(([packageName, requiredFiles]) => {
		const prebuildFiles = NATIVE_PREBUILD_FILE_NAMES.has(packageName)
			? nativeTargets.map((target) => nativePrebuildFile(target, packageName))
			: [];
		return { packageName, requiredFiles: [...requiredFiles, ...prebuildFiles], prebuildFiles };
	});
}

// `npm pack --json` file paths vary by npm version: some emit a `package/` prefix, others
// bare package-relative paths. Normalize to the bare form.
function packedFilePaths(packed) {
	return new Set((packed.files ?? []).map((file) => file.path.replace(/^package\//, "")));
}

// Published sourcemaps reference workspace sources that are never published, so they cannot
// resolve for consumers and only add install size (senpi#2362).
function assertNoSourcemaps(filePaths, packageName) {
	const maps = [...filePaths].filter((path) => path.endsWith(".map"));
	if (maps.length > 0) {
		throw new Error(`${packageName} package tarball must not ship sourcemaps (found ${maps.length}, e.g. ${maps[0]})`);
	}
}

export function assertPublishedWorkspacePackFiles(packed, sourcePackageName, options = {}) {
	const requiredNativePrebuildTargets = options.requiredNativePrebuildTargets ?? [];
	assertSupportedTargets(requiredNativePrebuildTargets);
	const check = publishedWorkspacePackageChecks().find(
		(candidate) => candidate.packageName === sourcePackageName,
	);
	const filePaths = packedFilePaths(packed);
	assertNoSourcemaps(filePaths, sourcePackageName);
	if (!check) return;
	const missing = [];
	for (const requiredFile of check.requiredFiles) {
		if (filePaths.has(requiredFile)) continue;
		// The platform native prebuild is optional: the pty loader falls back to a
		// child_process pipe when it is absent, so a publish runner without a committed or
		// built prebuild for its own platform must not fail the pack check.
		if (check.prebuildFiles.includes(requiredFile)) {
			console.warn(`Warning: packed ${sourcePackageName} has no native prebuild ${requiredFile} (runtime fallback applies).`);
			continue;
		}
		missing.push(requiredFile);
	}
	if (missing.length > 0) {
		throw new Error(`${sourcePackageName} package tarball is missing loader-visible files: ${missing.join(", ")}`);
	}
	// A publish that explicitly requires release-built targets (the publish-only run of
	// publish-npm.yml) must never ship a tarball that leaves those platforms on the pipe
	// fallback; every other target keeps the warn-only fallback above (senpi#1193).
	for (const target of requiredNativePrebuildTargets) {
		if (!NATIVE_PREBUILD_FILE_NAMES.has(sourcePackageName)) continue;
		const prebuild = nativePrebuildFile(target, sourcePackageName);
		if (filePaths.has(prebuild)) continue;
		throw new Error(`${sourcePackageName} package tarball is missing ${prebuild}; the publish requires this native prebuild. Stage packages/pty/native/prebuilds/${target}/ before publishing.`);
	}
}

const vendoredRequiredFiles = [
	"vendor/pi-client/index.js",
	"vendor/pi-client/index.d.ts",
	"vendor/pi-protocol/index.js",
	"vendor/pi-protocol/index.d.ts",
	"vendor/senpi-machine-ops/index.js",
	"vendor/senpi-machine-ops/index.d.ts",
	"vendor/senpi-machine-ops/process/in-process-holder.js",
];

// The Windows socket-secret bridge has no fallback (sisyphuslabs/omo-desktop-app#4199): a publish that names its
// targets must ship every one of them, the best-effort arm64 build included.
const SOCKET_SECRET_BRIDGE_TARGETS = ["win32-arm64", "win32-x64"];

export function socketSecretBridgeFile(target) {
	if (!SOCKET_SECRET_BRIDGE_TARGETS.includes(target)) {
		throw new Error(`Unsupported socket-secret bridge target: ${target}`);
	}
	return `native/socket-secret/prebuilds/${target}/senpi_socket_secret.${target}.node`;
}

// JavaScript under dist/ that ships as data, read from disk as text by the HTML export (config.ts getExportTemplateDir).
const SHIPPED_JS_ASSETS = /^dist\/core\/export-html\/(?:template\.js$|vendor\/)/;

/**
 * One copy of the code per install: the package's JavaScript is the bundle, and the per-file tree it is built from ships
 * only its declarations. Every `exports` target must be in the tarball, so a subpath cannot point at a file that was
 * left out.
 */
function assertSenpiShipsOneCopy(filePaths, manifest) {
	const perFile = [...filePaths].filter(
		(path) => path.startsWith("dist/") && path.endsWith(".js") && !path.startsWith("dist/bundle/") && !SHIPPED_JS_ASSETS.test(path),
	);
	if (perFile.length > 0) {
		throw new Error(
			`senpi package tarball must not ship the per-file JavaScript tree (found ${perFile.length}, e.g. ${perFile.slice(0, 3).join(", ")}); its entries load dist/bundle/.`,
		);
	}
	const targets = Object.values(manifest.exports ?? {}).flatMap((conditions) => Object.values(conditions));
	const missing = targets.map((target) => target.replace(/^\.\//, "")).filter((target) => !filePaths.has(target));
	if (missing.length > 0) {
		throw new Error(`senpi package tarball is missing exported files: ${missing.join(", ")}`);
	}
}

export function assertSenpiPackedWorkspaceFiles(packed, manifest, options = {}) {
	const requiredNativePrebuildTargets = options.requiredNativePrebuildTargets ?? [];
	assertSupportedTargets(requiredNativePrebuildTargets);
	const filePaths = packedFilePaths(packed);
	assertSenpiShipsOneCopy(filePaths, manifest);
	const missingBridges = (options.requiredSocketSecretTargets ?? [])
		.map((target) => socketSecretBridgeFile(target))
		.filter((path) => !filePaths.has(path));
	if (missingBridges.length > 0) {
		throw new Error(`senpi package tarball is missing the socket-secret bridge: ${missingBridges.join(", ")}. Stage packages/coding-agent/native/socket-secret/prebuilds/<target>/ before publishing.`);
	}
	// The tarball ships no dependency tree: every runtime dependency is a registry edge.
	const shippedNodeModules = [...filePaths].find((path) => path === "node_modules" || path.startsWith("node_modules/") || path.includes("/node_modules/"));
	if (shippedNodeModules) {
		throw new Error(`senpi package tarball must not ship node_modules (found ${shippedNodeModules}); dependencies resolve from the registry.`);
	}
	// npm ALWAYS packs a file literally named npm-shrinkwrap.json (files[] cannot exclude
	// it), and a shipped shrinkwrap overrides consumer resolution of the whole tree.
	const shippedShrinkwrap = [...filePaths].find((path) => path === "npm-shrinkwrap.json" || path.endsWith("/npm-shrinkwrap.json"));
	if (shippedShrinkwrap) {
		throw new Error(`senpi package tarball must not ship npm-shrinkwrap.json (found ${shippedShrinkwrap}).`);
	}
	assertNoSourcemaps(filePaths, "senpi");
	if (manifest.bundleDependencies !== undefined || manifest.bundledDependencies !== undefined) {
		throw new Error("senpi publish manifest must not declare bundleDependencies; dependencies resolve from the registry.");
	}
	const declared = ["dependencies", "optionalDependencies"].flatMap((field) => Object.entries(manifest[field] ?? {}));
	const unpublished = declared.map(([name]) => name).filter(isUnpublishedForkPackage);
	if (unpublished.length > 0) {
		throw new Error(`senpi package manifest declares packages that are never published, which bun cannot install (senpi#2141): ${unpublished.join(", ")}`);
	}
	const unaliased = declared.filter(([name, spec]) => ownedRegistryAliases.has(name) && !spec.startsWith(`npm:${ownedRegistryAliases.get(name)}@`));
	if (unaliased.length > 0) {
		throw new Error(`senpi package manifest must reach fork workspaces through their published aliases: ${unaliased.map(([name, spec]) => `${name}=${spec}`).join(", ")}`);
	}
	const missing = vendoredRequiredFiles.filter((path) => !filePaths.has(path));
	if (missing.length > 0) {
		throw new Error(`senpi package tarball is missing vendored workspace files: ${missing.join(", ")}`);
	}
	// A publish that names its release-built targets must ship each one's grep addon, or that platform's grep runs
	// the rg fallback (senpi#3513).
	const missingGrep = requiredNativePrebuildTargets
		.map((target) => nativePrebuildFile(target, "@code-yeongyu/senpi"))
		.filter((path) => !filePaths.has(path));
	if (missingGrep.length > 0) {
		throw new Error(`senpi package tarball is missing native grep prebuilds: ${missingGrep.join(", ")}. Stage packages/coding-agent/native/prebuilds/<target>/ before publishing.`);
	}
}
