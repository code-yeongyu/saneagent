import { accessSync, constants, existsSync, readFileSync, realpathSync } from "fs";
import { homedir, userInfo } from "os";
import { basename, dirname, join, resolve, sep, win32 } from "path";
import { fileURLToPath } from "url";
import { createBunLauncherRepairCommand } from "./bun-global-launcher.ts";
import { type BrandProfile, brandProfile, envValue } from "./core/brand.ts";
import { findNearestParentConfigDir } from "./nearest-parent-config.ts";
import { resolveInstallPath } from "./runtime-snapshot/marker.ts";
import { spawnProcessSync } from "./utils/child-process.ts";
import { AGENT_DIR_GUARD_PATH_FORMS_KEY, foldAgentDirGuardCase, normalizePath } from "./utils/paths.ts";
import { stripBom } from "./utils/text.ts";

// =============================================================================
// Package Detection
// =============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Detect if we're running as a Bun compiled binary.
 * Bun binaries have import.meta.url containing "$bunfs", "~BUN", or "%7EBUN" (Bun's virtual filesystem path)
 */
export const isBunBinary =
	import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN") || import.meta.url.includes("%7EBUN");

/** Detect if Bun is the runtime (compiled binary or bun run) */
export const isBunRuntime = !!process.versions.bun;

/**
 * True for paths inside Bun's compiled-binary virtual filesystem (`/$bunfs/…`, `~BUN…`, `%7EBUN…`).
 * Such a path exists only inside the process: existsSync passes, descriptor-based readers get
 * ENOENT, and no other process can open it, so it must never be advertised as a file location
 * (senpi#3799).
 */
export function isBunVirtualPath(path: string): boolean {
	return path.includes("$bunfs") || path.includes("~BUN") || path.includes("%7EBUN");
}

/** Detect the esbuild-bundled Node.js distribution. */
declare const PI_BUNDLED_NODE: boolean;
export const isBundledNode = typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE;

// =============================================================================
// Install Method Detection
// =============================================================================

export type InstallMethod = "bun-binary" | "npm" | "pnpm" | "yarn" | "bun" | "unknown";

interface SelfUpdateCommandStep {
	command: string;
	args: string[];
	display: string;
}

export interface SelfUpdateCommand extends SelfUpdateCommandStep {
	steps?: SelfUpdateCommandStep[];
}

export type SelfUpdatePackageTarget = string | { packageName: string; installSpec?: string };

function normalizeSelfUpdatePackageTarget(target: SelfUpdatePackageTarget): {
	packageName: string;
	installSpec: string;
} {
	if (typeof target === "string") {
		return { packageName: target, installSpec: target };
	}
	return { packageName: target.packageName, installSpec: target.installSpec ?? target.packageName };
}

function makeSelfUpdateCommand(
	installStep: SelfUpdateCommandStep,
	uninstallStep?: SelfUpdateCommandStep,
	postInstallStep?: SelfUpdateCommandStep,
): SelfUpdateCommand {
	const steps = [
		...(uninstallStep ? [uninstallStep] : []),
		installStep,
		...(postInstallStep ? [postInstallStep] : []),
	];
	if (steps.length === 1) return installStep;
	return {
		...installStep,
		display: steps.map((step) => step.display).join(" && "),
		steps,
	};
}

function makeSelfUpdateCommandStep(command: string, args: string[]): SelfUpdateCommandStep {
	return {
		command,
		args,
		display: [command, ...args].map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
	};
}

export function detectInstallMethod(): InstallMethod {
	if (isBunBinary) {
		return "bun-binary";
	}

	const moduleDir = resolveInstallPath(__dirname, findNodePackageDir(__dirname));
	const resolvedPath = `${moduleDir}\0${process.execPath || ""}`.toLowerCase().replace(/\\/g, "/");

	if (resolvedPath.includes("/pnpm/") || resolvedPath.includes("/.pnpm/")) {
		return "pnpm";
	}
	if (resolvedPath.includes("/yarn/") || resolvedPath.includes("/.yarn/")) {
		return "yarn";
	}
	if (isBunRuntime || resolvedPath.includes("/install/global/node_modules/")) {
		return "bun";
	}
	if (resolvedPath.includes("/npm/") || resolvedPath.includes("/node_modules/")) {
		return "npm";
	}

	return "unknown";
}

function getInferredNpmInstall(): { root: string; prefix: string } | undefined {
	const packageDir = getInstallPackageDir();
	const path = process.platform === "win32" || packageDir.includes("\\") ? win32 : { basename, dirname };
	const parent = path.dirname(packageDir);
	let root: string | undefined;
	if (path.basename(parent).startsWith("@") && path.basename(path.dirname(parent)) === "node_modules") {
		root = path.dirname(parent);
	} else if (path.basename(parent) === "node_modules") {
		root = parent;
	}
	if (!root) return undefined;
	const rootParent = path.dirname(root);
	if (path.basename(rootParent) === "lib") return { root, prefix: path.dirname(rootParent) };
	// Windows global npm prefixes use `<prefix>\\node_modules`, which is
	// indistinguishable from local project installs by path shape alone. Do not
	// infer unsupported Windows custom prefixes without `npm root -g` evidence.
	return undefined;
}

function getSelfUpdateCommandForMethod(
	method: InstallMethod,
	installedPackageName: string,
	updatePackageTarget: SelfUpdatePackageTarget = installedPackageName,
	npmCommand?: string[],
): SelfUpdateCommand | undefined {
	const target = normalizeSelfUpdatePackageTarget(updatePackageTarget);
	switch (method) {
		case "bun-binary":
			return undefined;
		case "pnpm": {
			const match = readCommandOutput("pnpm", ["root", "-g"])
				? undefined
				: /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getInstallPackageDir());
			const binDirArgs = match
				? [`--config.global-bin-dir=${process.env.PNPM_HOME || dirname(dirname(match[1]))}`]
				: [];
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("pnpm", [
					"install",
					"-g",
					"--ignore-scripts",
					"--config.minimumReleaseAge=0",
					...binDirArgs,
					target.installSpec,
				]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("pnpm", ["remove", "-g", ...binDirArgs, installedPackageName]),
			);
		}
		case "yarn":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("yarn", ["global", "add", "--ignore-scripts", target.installSpec]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("yarn", ["global", "remove", installedPackageName]),
			);
		case "bun": {
			const binDir = readCommandOutput("bun", ["pm", "bin", "-g"]);
			if (!binDir) return undefined;
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("bun", [
					"install",
					"-g",
					"--ignore-scripts",
					"--minimum-release-age=0",
					target.installSpec,
				]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("bun", ["uninstall", "-g", installedPackageName]),
				process.platform === "win32"
					? undefined
					: createBunLauncherRepairCommand(binDir, target.packageName, APP_NAME),
			);
		}
		case "npm": {
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			const inferred = npmCommand?.length ? undefined : getInferredNpmInstall();
			const prefixArgs = [...npmArgs, ...(inferred ? ["--prefix", inferred.prefix] : [])];
			const installStep = makeSelfUpdateCommandStep(command, [
				...prefixArgs,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				target.installSpec,
			]);
			const uninstallStep =
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep(command, [...prefixArgs, "uninstall", "-g", installedPackageName]);
			return makeSelfUpdateCommand(installStep, uninstallStep);
		}
		case "unknown":
			return undefined;
	}
}

function readCommandOutput(
	command: string,
	args: string[],
	options: { requireSuccess?: boolean } = {},
): string | undefined {
	const result = spawnProcessSync(command, args, {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status === 0) return result.stdout.trim() || undefined;
	if (options.requireSuccess) {
		const reason = result.error?.message || result.stderr.trim() || `exit code ${result.status ?? "unknown"}`;
		throw new Error(`Failed to run ${[command, ...args].join(" ")}: ${reason}`);
	}
	return undefined;
}

function getGlobalPackageRoots(method: InstallMethod, _packageName: string, npmCommand?: string[]): string[] {
	switch (method) {
		case "npm": {
			const configured = !!npmCommand?.length;
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			if (configured && command === "bun") {
				const bunBin = readCommandOutput(command, [...npmArgs, "pm", "bin", "-g"], {
					requireSuccess: true,
				});
				const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
				if (bunBin) {
					roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
				}
				return roots;
			}
			const root = readCommandOutput(command, [...npmArgs, "root", "-g"], {
				requireSuccess: configured,
			});
			const inferred = configured ? undefined : getInferredNpmInstall();
			return [root, inferred?.root].filter((x): x is string => !!x);
		}
		case "pnpm": {
			const root = readCommandOutput("pnpm", ["root", "-g"]);
			if (root) return [root, dirname(root)];
			const match = /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getInstallPackageDir());
			return match ? [match[1]] : [];
		}
		case "yarn": {
			const dir = readCommandOutput("yarn", ["global", "dir"]);
			return dir ? [dir, join(dir, "node_modules")] : [];
		}
		case "bun": {
			const bunBin = readCommandOutput("bun", ["pm", "bin", "-g"]);
			const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
			if (bunBin) {
				roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
			}
			return roots;
		}
		case "bun-binary":
		case "unknown":
			return [];
	}
}

function normalizeExistingPathForComparison(path: string, resolveSymlinks: boolean): string | undefined {
	const resolvedPath = resolve(path);
	if (!existsSync(resolvedPath)) {
		return undefined;
	}
	let normalizedPath = resolvedPath;
	if (resolveSymlinks) {
		try {
			normalizedPath = realpathSync(resolvedPath);
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") {
		normalizedPath = normalizedPath.toLowerCase();
	}
	return normalizedPath;
}

function getPathComparisonCandidates(path: string): string[] {
	return Array.from(
		new Set(
			[normalizeExistingPathForComparison(path, false), normalizeExistingPathForComparison(path, true)].filter(
				(candidate): candidate is string => !!candidate,
			),
		),
	);
}

function getEntrypointPackageDir(): string | undefined {
	const entrypoint = process.argv[1];
	if (!entrypoint) return undefined;
	let dir = dirname(entrypoint);
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	return undefined;
}

function isSelfUpdatePathWritable(): boolean {
	const packageDir = getInstallPackageDir();
	try {
		accessSync(packageDir, constants.W_OK);
		accessSync(dirname(packageDir), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function isManagedByGlobalPackageManager(method: InstallMethod, packageName: string, npmCommand?: string[]): boolean {
	const packageDirs = [getInstallPackageDir(), getEntrypointPackageDir()].filter((dir): dir is string => !!dir);
	const packageDirCandidates = packageDirs.flatMap((dir) => getPathComparisonCandidates(dir));
	return getGlobalPackageRoots(method, packageName, npmCommand).some((root) => {
		return getPathComparisonCandidates(root).some((normalizedRoot) => {
			const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
			return packageDirCandidates.some((packageDir) => packageDir.startsWith(rootPrefix));
		});
	});
}

export function getSelfUpdateCommand(
	packageName: string,
	npmCommand?: string[],
	updatePackageTarget: SelfUpdatePackageTarget = packageName,
): SelfUpdateCommand | undefined {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName, updatePackageTarget, npmCommand);
	if (!command || !isManagedByGlobalPackageManager(method, packageName, npmCommand) || !isSelfUpdatePathWritable()) {
		return undefined;
	}
	return command;
}

export function getSelfUpdateUnavailableInstruction(
	packageName: string,
	npmCommand?: string[],
	updatePackageTarget: SelfUpdatePackageTarget = packageName,
): string {
	const method = detectInstallMethod();
	const target = normalizeSelfUpdatePackageTarget(updatePackageTarget);
	if (method === "bun-binary") {
		return `Download from: https://github.com/code-yeongyu/senpi/releases/latest`;
	}
	const command = getSelfUpdateCommandForMethod(method, packageName, target, npmCommand);
	if (command) {
		if (isManagedByGlobalPackageManager(method, packageName, npmCommand) && !isSelfUpdatePathWritable()) {
			return `This installation is managed by a global ${method} install, but the install path is not writable. Update it yourself with: ${command.display}`;
		}
		return `This installation is not managed by a global ${method} install. Update it with the package manager, wrapper, or source checkout that provides it.`;
	}
	return `Update ${target.installSpec} using the package manager, wrapper, or source checkout that provides this installation.`;
}

export function getUpdateInstruction(packageName: string): string {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName);
	if (command) {
		return `Run: ${command.display}`;
	}
	return getSelfUpdateUnavailableInstruction(packageName);
}

// =============================================================================
// Package Asset Paths (shipped with executable)
// =============================================================================

/**
 * Get the base directory for resolving package assets (themes, package.json, README.md, CHANGELOG.md).
 * - For Bun binary: returns the directory containing the executable
 * - For Node.js and tsx: returns the package root containing package.json
 * - Ignores Bun binary metadata copied into dist/ when the package root is available
 */
export function findNodePackageDir(startDir: string): string {
	let dir = startDir;
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			const parent = dirname(dir);
			// build:binary places Bun's metadata inside dist/. Node still needs the
			// package root so its dist-relative asset paths do not become dist/dist/.
			if (basename(dir) === "dist" && existsSync(join(parent, "package.json"))) {
				return parent;
			}
			return dir;
		}
		dir = dirname(dir);
	}
	return startDir;
}

export function getPackageDir(): string {
	// Allow override via environment variable (useful for Nix/Guix where store paths tokenize poorly)
	const envDir = envValue("PACKAGE_DIR");
	if (envDir) {
		return normalizePath(envDir);
	}

	if (isBunBinary) {
		// Bun binary: process.execPath points to the compiled executable
		return dirname(process.execPath);
	}
	// The module does not move while the process runs, and renderers ask for this per tool card per frame.
	nodePackageDir ??= findNodePackageDir(__dirname);
	return nodePackageDir;
}

let nodePackageDir: string | undefined;

/**
 * Where the package manager installed this package. Equals `getPackageDir()` except in a process
 * running from its runtime snapshot (`runtime-snapshot/`), whose assets live in the snapshot.
 */
export function getInstallPackageDir(): string {
	const packageDir = getPackageDir();
	return resolveInstallPath(packageDir, packageDir);
}

/** One asset directory shipped with the package, in both the Bun-binary and Node layouts. */
interface ShippedAsset {
	/** Directory name next to a compiled Bun binary. */
	readonly binaryDir: string;
	/** Path segments under the package's src/ or dist/ root. */
	readonly sourceSegments: readonly string[];
	/** A file the directory must contain; a root without it does not ship this asset. */
	readonly probe: string;
}

const THEMES_ASSET: ShippedAsset = {
	binaryDir: "theme",
	sourceSegments: ["modes", "interactive", "theme"],
	probe: "dark.json",
};

const EXPORT_TEMPLATE_ASSET: ShippedAsset = {
	binaryDir: "export-html",
	sourceSegments: ["core", "export-html"],
	probe: "template.html",
};

const INTERACTIVE_ASSETS: ShippedAsset = {
	binaryDir: "assets",
	sourceSegments: ["modes", "interactive", "assets"],
	probe: "clankolas.png",
};

const IMAGEGEN_SKILL_ASSET: ShippedAsset = {
	binaryDir: "skill",
	sourceSegments: ["core", "extensions", "builtin", "imagegen", "skill"],
	probe: "SKILL.md",
};

function assetDirIn(root: string, asset: ShippedAsset): string {
	if (isBunBinary) {
		return join(root, asset.binaryDir);
	}
	const srcOrDist = existsSync(join(root, "src")) ? "src" : "dist";
	return join(root, srcOrDist, ...asset.sourceSegments);
}

/**
 * Resolve a shipped asset directory, preferring PACKAGE_DIR but never trusting it blindly.
 *
 * PACKAGE_DIR relocates the package root (Nix/Guix store paths), and a Bun binary that embeds this
 * CLI pins it to the binary's own root. When such a root is inherited by a Node install of the CLI,
 * the Node layout resolves under it to a directory that cannot exist and startup dies on ENOENT
 * (an omo binary keeps its themes in a flat theme/, so the inherited root has no dist/ tree at all).
 * Fall back to the running install whenever the preferred root does not actually ship the asset. When
 * neither ships it the install is genuinely broken, and the running install's own path is returned so
 * the resulting error names the tree that was supposed to carry the asset rather than a foreign root.
 */
function resolveShippedAssetDir(asset: ShippedAsset): string {
	const preferred = assetDirIn(getPackageDir(), asset);
	if (existsSync(join(preferred, asset.probe))) {
		return preferred;
	}
	return assetDirIn(isBunBinary ? dirname(process.execPath) : findNodePackageDir(__dirname), asset);
}

/**
 * Get path to built-in themes directory (shipped with package)
 * - For Bun binary: theme/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/theme/
 * - For tsx (src/): src/modes/interactive/theme/
 */
export function getThemesDir(): string {
	return resolveShippedAssetDir(THEMES_ASSET);
}

/**
 * Get path to HTML export template directory (shipped with package)
 * - For Bun binary: export-html/ next to executable
 * - For Node.js (dist/): dist/core/export-html/
 * - For tsx (src/): src/core/export-html/
 */
export function getExportTemplateDir(): string {
	return resolveShippedAssetDir(EXPORT_TEMPLATE_ASSET);
}

/** Get path to package.json */
export function getPackageJsonPath(): string {
	return join(getPackageDir(), "package.json");
}

/** Get path to README.md */
export function getReadmePath(): string {
	return resolve(join(getPackageDir(), "README.md"));
}

/** Get path to docs directory */
export function getDocsPath(): string {
	return resolve(join(getPackageDir(), "docs"));
}

/** Get path to examples directory */
export function getExamplesPath(): string {
	return resolve(join(getPackageDir(), "examples"));
}

/** Get path to CHANGELOG.md */
export function getChangelogPath(): string {
	return resolve(join(getPackageDir(), "CHANGELOG.md"));
}

/**
 * Get path to built-in interactive assets directory.
 * - For Bun binary: assets/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/assets/
 * - For tsx (src/): src/modes/interactive/assets/
 */
export function getInteractiveAssetsDir(): string {
	return resolveShippedAssetDir(INTERACTIVE_ASSETS);
}

/**
 * Get path to the bundled imagegen skill directory.
 * PACKAGE_DIR relocates it like every shipped asset, so it also picks the imagegen skill text the model reads and the
 * directory the read tool may open for it.
 * - For Bun binary: skill/ next to executable
 * - For Node.js (dist/): dist/core/extensions/builtin/imagegen/skill/
 * - For tsx (src/): src/core/extensions/builtin/imagegen/skill/
 */
export function getImagegenSkillDir(): string {
	return resolveShippedAssetDir(IMAGEGEN_SKILL_ASSET);
}

/** Get path to a bundled interactive asset */
export function getBundledInteractiveAssetPath(name: string): string {
	return join(getInteractiveAssetsDir(), name);
}

// =============================================================================
// App Config (from package.json piConfig)
// =============================================================================

interface PackageJson {
	name?: string;
	version?: string;
	piConfig?: {
		name?: string;
		configDir?: string;
	};
}

let pkg: PackageJson = {};
try {
	pkg = JSON.parse(stripBom(readFileSync(getPackageJsonPath(), "utf-8"))) as PackageJson;
} catch (e: unknown) {
	const err = e as NodeJS.ErrnoException;
	if (err.code !== "ENOENT") throw e;
}

const piConfigName: string | undefined = pkg.piConfig?.name;

/**
 * A distribution repackaging this engine injects its brand once. The profile is consumed
 * here - which also scrubs the variable - so every process spawned later inherits a clean
 * environment and keeps the engine's own identity.
 */
export const BRAND: BrandProfile | undefined = brandProfile();

export const PACKAGE_NAME: string = pkg.name || "@earendil-works/pi-coding-agent";
export const APP_NAME: string = BRAND?.name || piConfigName || "pi";
/** Command-line name; brands whose binary differs from their display name set this. */
export const APP_COMMAND: string = BRAND?.command ?? APP_NAME;
export const APP_TITLE: string = BRAND?.name || (piConfigName ? APP_NAME : "π");
export const CONFIG_DIR_NAME: string = BRAND?.configDir || pkg.piConfig?.configDir || ".pi";
/** True when the brand stores agent state directly under the config dir, with no `agent` segment. */
export const CONFIG_FLAT_LAYOUT: boolean = BRAND?.flatLayout === true;
export const VERSION: string = pkg.version || "0.0.0";
/** Version shown to users; VERSION stays the engine version used for update comparisons. */
export const DISPLAY_VERSION: string = BRAND?.displayVersion || VERSION;

// e.g., PI_CODING_AGENT_DIR or TAU_CODING_AGENT_DIR
/** Primary environment prefix for this product; legacy prefixes stay readable. */
export const ENV_PREFIX: string = BRAND?.envPrefix || APP_NAME.toUpperCase();
export const ENV_AGENT_DIR = `${ENV_PREFIX}_CODING_AGENT_DIR`;
export const ENV_SESSION_DIR = `${ENV_PREFIX}_CODING_AGENT_SESSION_DIR`;

export function expandTildePath(path: string): string {
	return normalizePath(path);
}

/**
 * Base URL of an opt-in `/share` viewer, or undefined. There is no default: a
 * viewer receives the gist id, so only one the user configured is used (#3524).
 */
export function getShareViewerBase(): string | undefined {
	return envValue("SHARE_VIEWER_URL")?.trim() || undefined;
}

/** True when `/share` is switched off for this machine (`<PREFIX>_DISABLE_SHARE=1`). */
export function isShareDisabledByEnvironment(): boolean {
	const value = envValue("DISABLE_SHARE")?.trim().toLowerCase();
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

// =============================================================================
// User Config Paths (~/.senpi/agent/*)
// =============================================================================

/** Marker file that identifies a flat-layout config directory. */
export const FLAT_LAYOUT_SENTINEL = "settings.json";

/**
 * Resolve the agent config directory from an explicit environment.
 *
 * A flat-layout brand keeps its state directly under the config directory, so it looks for
 * the settings file as proof rather than for an `agent` subdirectory - the config directory
 * name may also be used by unrelated project tooling.
 */
export function resolveAgentDir(cwd: string, homeDir: string, envDir?: string): string {
	if (envDir) {
		return normalizePath(envDir, { homeDir });
	}
	if (CONFIG_FLAT_LAYOUT) {
		const flatProjectDir = findNearestParentConfigDir(cwd, homeDir, CONFIG_DIR_NAME, undefined, FLAT_LAYOUT_SENTINEL);
		return flatProjectDir ?? join(homeDir, CONFIG_DIR_NAME);
	}
	const projectConfigDir = findNearestParentConfigDir(cwd, homeDir, CONFIG_DIR_NAME, "agent");
	return projectConfigDir ? join(projectConfigDir, "agent") : join(homeDir, CONFIG_DIR_NAME, "agent");
}

/** Config directories of the shipped brands; the active brand's own directory is added at call time. */
const KNOWN_BRAND_CONFIG_DIRS = [".senpi", ".omo", ".pi"] as const;

/**
 * A test run resolved a path inside the real user's config directory, where its writes would land in live state:
 * the agent directory (#3867) or a settings file written there (#6246).
 */
export class RealAgentDirInTestError extends Error {
	override readonly name = "RealAgentDirInTestError";
	readonly agentDir: string;

	constructor(agentDir: string, what = "agent directory") {
		super(
			`Refusing to use the real ${what} ${agentDir} from a test run. ` +
				"Point <BRAND>_CODING_AGENT_DIR at a temp dir, or set SENPI_TEST_USE_REAL_AGENT_DIR=1 to opt in.",
		);
		this.agentDir = agentDir;
	}
}

/** Set only by senpi's own test harness (scripts/test-agent-dir.mjs), never inferred from VITEST or NODE_ENV. */
function isGuardedTestRun(env: NodeJS.ProcessEnv): boolean {
	return env.SENPI_TEST_AGENT_DIR_GUARD === "1";
}

/** Looks up the home the guard protects; called only inside a guarded test run (senpi#6246 review). */
export type AccountHomeLookup = () => string;

let cachedAccountHome: string | undefined;

/**
 * The real account home from the account database, read once per process. When that lookup fails the guard fails
 * closed on `$HOME` instead of switching itself off. Bun answers `$HOME` for this lookup, which is why
 * `guardedHomes` adds the home the test harness recorded (senpi#8527).
 */
function accountHome(): string {
	if (cachedAccountHome === undefined) {
		let home: string | undefined;
		try {
			home = userInfo().homedir || undefined;
		} catch {
			home = undefined;
		}
		cachedAccountHome = home ?? homedir();
	}
	return cachedAccountHome;
}

/**
 * Throws `RealAgentDirInTestError` when a senpi test run (`SENPI_TEST_AGENT_DIR_GUARD=1`) resolves an agent
 * directory inside the real user's brand config directory. On Node the real home comes from the account
 * database, not `$HOME`, so a test that redirects `$HOME` to a temp dir still resolves freely; `guardedHomes`
 * covers Bun.
 */
export function assertAgentDirAllowedInTests(
	agentDir: string,
	activeConfigDirName: string,
	env: NodeJS.ProcessEnv = process.env,
	lookupHome: AccountHomeLookup = accountHome,
): void {
	if (isInRealConfigDirInTests(agentDir, activeConfigDirName, env, lookupHome)) refuse(agentDir, "agent directory");
}

/**
 * Throws `RealAgentDirInTestError` when a senpi test run is about to write a settings file inside the real user's
 * brand config directory (#6246): `~/.senpi/settings.json` is the project settings file of a project rooted at the
 * home directory, so a fixture whose project resolved there broke every later session opened in that home.
 */
export function assertSettingsWriteAllowedInTests(
	path: string,
	env: NodeJS.ProcessEnv = process.env,
	lookupHome: AccountHomeLookup = accountHome,
): void {
	if (isInRealConfigDirInTests(path, CONFIG_DIR_NAME, env, lookupHome)) refuse(path, "settings file");
}

/** A refusal is also one stderr line naming the path, so a test that swallows the error still shows it. */
function refuse(path: string, what: string): never {
	const target = resolve(path);
	process.stderr.write(`senpi test guard: refused the real ${what} ${target}\n`);
	throw new RealAgentDirInTestError(target, what);
}

function isInRealConfigDirInTests(
	path: string,
	activeConfigDirName: string,
	env: NodeJS.ProcessEnv,
	lookupHome: AccountHomeLookup,
): boolean {
	if (!isGuardedTestRun(env) || env.SENPI_TEST_USE_REAL_AGENT_DIR === "1") return false;
	const targets = guardPathForms(path);
	const configDirs = [...new Set([...KNOWN_BRAND_CONFIG_DIRS, activeConfigDirName])];
	return guardedHomes(env, lookupHome).some((home) =>
		configDirs.some((configDir) =>
			guardPathForms(join(home, configDir)).some((root) =>
				targets.some((target) => target === root || target.startsWith(root + sep)),
			),
		),
	);
}

/**
 * The homes whose config directories are refused: this process's account lookup, and the home senpi's test harness
 * recorded before any test redirected `$HOME` (`scripts/test-agent-dir.mjs`). Bun answers `$HOME` for the lookup,
 * so without the recorded home a redirected `$HOME` hides the real account's config directory there (senpi#8527).
 */
function guardedHomes(env: NodeJS.ProcessEnv, lookupHome: AccountHomeLookup): readonly string[] {
	const recorded = env.SENPI_TEST_AGENT_DIR_GUARD_HOME;
	return recorded ? [...new Set([lookupHome(), recorded])] : [lookupHome()];
}

type GuardPathForms = (path: string) => readonly string[];

function isGuardPathForms(value: unknown): value is GuardPathForms {
	return typeof value === "function";
}

/**
 * The forms the test preload's canonicalization gives a path. A process a test spawns has no preload, and a hook may
 * answer nothing: both compare the absolute path as written, case-folded where the file system is (senpi#8526).
 */
function guardPathForms(path: string): readonly string[] {
	const installed: unknown = Reflect.get(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY);
	const forms = isGuardPathForms(installed) ? installed(path) : [];
	return forms.length > 0 ? forms : [foldAgentDirGuardCase(resolve(path))];
}

/** Get the agent config directory (e.g., ~/.senpi/agent/) */
export function getAgentDir(): string {
	const agentDir = resolveAgentDir(process.cwd(), homedir(), envValue("CODING_AGENT_DIR"));
	assertAgentDirAllowedInTests(agentDir, CONFIG_DIR_NAME);
	return agentDir;
}

/**
 * Short, display-only spelling of the agent directory for help text and tips, e.g.
 * `~/.omo` for a flat brand or `~/.senpi/agent` for the engine layout.
 */
export function agentDirLabel(): string {
	return CONFIG_FLAT_LAYOUT ? `~/${CONFIG_DIR_NAME}` : `~/${CONFIG_DIR_NAME}/agent`;
}

/** Get path to user's custom themes directory */
export function getCustomThemesDir(): string {
	return join(getAgentDir(), "themes");
}

/** Get path to models.json */
export function getModelsPath(): string {
	return join(getAgentDir(), "models.json");
}

/** Get path to auth.json */
export function getAuthPath(): string {
	return join(getAgentDir(), "auth.json");
}

/** Get path to settings.json */
export function getSettingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

/** Get path to tools directory */
export function getToolsDir(): string {
	return join(getAgentDir(), "tools");
}

/** Get path to managed binaries directory (fd, rg) */
export function getBinDir(): string {
	return join(getAgentDir(), "bin");
}

/** Get path to prompt templates directory */
export function getPromptsDir(): string {
	return join(getAgentDir(), "prompts");
}

/** Get path to sessions directory */
export function getSessionsDir(): string {
	return join(getAgentDir(), "sessions");
}

/** Get path to debug log file */
export function getDebugLogPath(): string {
	return join(getAgentDir(), `${APP_NAME}-debug.log`);
}
