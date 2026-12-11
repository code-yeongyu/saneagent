import { compare, valid } from "semver";
import { detectInstallMethod, type InstallMethod, PACKAGE_NAME } from "../config.ts";
import { type BrandUpdateChannel, brandProfile, envValue } from "../core/brand.ts";
import { fetchWithRetry } from "./management-http.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

const REGISTRY_BASE_URL = "https://registry.npmjs.org";
const LATEST_VERSION_URL = `${REGISTRY_BASE_URL}/${encodeURIComponent(PACKAGE_NAME)}/latest`;

/** Registry endpoint answering "what version does this product publish right now?". */
function latestVersionUrl(channel: BrandUpdateChannel | undefined): string {
	return channel
		? `${REGISTRY_BASE_URL}/-/package/${encodeURIComponent(channel.packageName)}/dist-tags`
		: LATEST_VERSION_URL;
}

// A standalone binary can only be updated from a GitHub Release ("Download from: .../releases/latest" in config.ts),
// and npm can publish before that release exists (senpi#6633), so a binary reads the latest release, never npm.
const LATEST_RELEASE_URL = "https://api.github.com/repos/code-yeongyu/senpi/releases/latest";

/** Version of the latest GitHub Release, from its tag; drafts and prereleases are not installable. */
export function readLatestReleaseVersion(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const release = payload as Record<string, unknown>;
	if (release.draft === true || release.prerelease === true) return undefined;
	const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
	const version = tag.startsWith("v") ? tag.slice(1) : tag;
	return version || undefined;
}

/** Reads the available version out of whichever registry document was fetched. */
export function readAvailableVersion(payload: unknown, channel: BrandUpdateChannel | undefined): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const source = payload as Record<string, unknown>;
	const raw = channel ? source[channel.distTag] : source.version;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;
const RELEASE_CHANGELOG_BASE_URL = "https://github.com/code-yeongyu/senpi/blob";
const RELEASE_CHANGELOG_PATH = "packages/coding-agent/CHANGELOG.md";
// Month and day may be zero-padded (`2026.11.02-1` as stamped in package.json) or not (npm's normalized
// `2026.11.2-1`); a `-1` revision is the same release as the bare date.
const SENPI_CALVER_PATTERN = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-([1-9]\d*))?$/;

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	note?: string;
}

function parseSenpiCalVer(version: string): readonly [number, number, number, number] | undefined {
	const match = SENPI_CALVER_PATTERN.exec(version);
	if (!match) {
		return undefined;
	}
	return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)];
}
/** Unpadded form semver accepts, used when a CalVer version is compared with a plain semver version. */
function canonicalCalVer([year, month, day, revision]: readonly [number, number, number, number]): string {
	return revision > 1 ? `${year}.${month}.${day}-${revision}` : `${year}.${month}.${day}`;
}

/** Include useful errno details hidden behind Node's generic "fetch failed" error. */
export function formatVersionCheckError(error: unknown): string {
	const rootMessage = error instanceof Error && error.message ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	const causes = cause instanceof AggregateError ? cause.errors : cause === undefined ? [] : [cause];
	const codes = causes
		.map((value) =>
			typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
				? value.code
				: undefined,
		)
		.filter((code): code is string => code !== undefined);

	if (codes.length > 0) return `${rootMessage} (${[...new Set(codes)].join(", ")})`;
	const causeMessage = causes.find(
		(value): value is Error => value instanceof Error && Boolean(value.message),
	)?.message;
	return causeMessage ? `${rootMessage} (cause: ${causeMessage})` : rootMessage;
}
export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const leftTrimmed = leftVersion.trim();
	const rightTrimmed = rightVersion.trim();
	const leftCalVer = parseSenpiCalVer(leftTrimmed);
	const rightCalVer = parseSenpiCalVer(rightTrimmed);
	if (leftCalVer && rightCalVer) {
		for (let index = 0; index < leftCalVer.length; index++) {
			if (leftCalVer[index] !== rightCalVer[index]) {
				return leftCalVer[index] < rightCalVer[index] ? -1 : 1;
			}
		}
		return 0;
	}

	const left = valid(leftCalVer ? canonicalCalVer(leftCalVer) : leftTrimmed);
	const right = valid(rightCalVer ? canonicalCalVer(rightCalVer) : rightTrimmed);
	if (!left || !right) {
		return undefined;
	}
	return compare(left, right);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	// Unparseable pairs (e.g. branded build labels) are never "newer": an update
	// we cannot order is not one we can advertise.
	return comparison !== undefined && comparison > 0;
}

export function getReleaseChangelogUrl(version: string): string {
	const trimmedVersion = version.trim();
	const channel = brandProfile()?.update;
	if (channel?.changelogUrl) {
		return channel.changelogUrl.replace("{version}", () => trimmedVersion);
	}
	const tag = trimmedVersion.startsWith("v") ? trimmedVersion : `v${trimmedVersion}`;
	return `${RELEASE_CHANGELOG_BASE_URL}/${tag}/${RELEASE_CHANGELOG_PATH}`;
}

export interface VersionCheckOptions {
	timeoutMs?: number;
	retry?: boolean;
	/** Defaults to the running install; tests pass it explicitly. */
	installMethod?: InstallMethod;
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: VersionCheckOptions = {},
): Promise<LatestPiRelease | undefined> {
	if (envValue("OFFLINE")) return undefined;

	const brand = brandProfile();
	const channel = brand?.update;
	if (brand && !channel) {
		// The engine's own releases are not installable from inside a branded distribution, so
		// advertising them would send the user after an update they cannot apply.
		return undefined;
	}
	const fromRelease = !channel && (options.installMethod ?? detectInstallMethod()) === "bun-binary";
	const response = await fetchWithRetry(
		fromRelease ? LATEST_RELEASE_URL : latestVersionUrl(channel),
		{
			headers: {
				"User-Agent": getPiUserAgent(currentVersion),
				accept: fromRelease ? "application/vnd.github+json" : "application/json",
			},
		},
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
	);
	if (!response.ok) return undefined;

	if (fromRelease) {
		const releaseVersion = readLatestReleaseVersion(await response.json());
		return releaseVersion ? { version: releaseVersion } : undefined;
	}
	const data = (await response.json()) as { packageName?: unknown; version?: unknown; note?: unknown };
	const availableVersion = readAvailableVersion(data, channel);
	if (!availableVersion) {
		return undefined;
	}
	if (channel) {
		return { version: availableVersion, packageName: channel.packageName };
	}
	const packageName =
		typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : undefined;
	const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : undefined;
	return { version: availableVersion, packageName, note };
}

export async function getLatestPiVersion(
	currentVersion: string,
	options: VersionCheckOptions = {},
): Promise<string | undefined> {
	return (await getLatestPiRelease(currentVersion, options))?.version;
}

export async function checkForNewPiVersion(
	currentVersion: string,
	options: Pick<VersionCheckOptions, "installMethod"> = {},
): Promise<LatestPiRelease | undefined> {
	if (envValue("SKIP_VERSION_CHECK")) return undefined;

	try {
		const latestRelease = await getLatestPiRelease(currentVersion, options);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
