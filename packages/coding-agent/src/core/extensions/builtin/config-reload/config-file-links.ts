import { realpathSync, type Stats, statSync } from "node:fs";
import { basename, dirname, sep } from "node:path";

/** The agent dir's config files: the only names a watcher follows through a symlink. */
export const CONFIG_FILE_NAMES = ["settings.jsonc", "settings.json", "models.json", "keybindings.json"] as const;

/** Pseudo filesystems whose "files" are not configuration, whatever their stat says. */
const DENIED_ROOTS = ["/proc", "/sys", "/dev"] as const;

export type LinkTargetStat = Pick<Stats, "uid" | "mode" | "isFile">;

export type ConfigFileLinkPolicy = {
	/** Test seam for ownership and mode; production stats the resolved target. */
	readonly stat: ((path: string) => LinkTargetStat) | undefined;
	readonly uid: number | undefined;
};

type LinkResolution =
	| { readonly kind: "followed"; readonly realPath: string }
	| { readonly kind: "missing" }
	| { readonly kind: "refused"; readonly realPath: string; readonly reason: string };

/**
 * Decides whether one symlinked config file in `rootDir` is followed. A
 * dangling link counts as missing. The final target must be a regular file
 * outside the pseudo filesystems; a target outside `rootDir` must also belong
 * to this process's user and be writable by nobody else, so a link cannot
 * hand the reload trigger to a file another account controls.
 */
function resolveConfigFileLink(linkPath: string, rootDir: string, policy: ConfigFileLinkPolicy): LinkResolution {
	if (!CONFIG_FILE_NAMES.some((name) => name === basename(linkPath))) return { kind: "missing" };
	let realPath: string;
	let stats: LinkTargetStat;
	try {
		realPath = realpathSync(linkPath);
		if (DENIED_ROOTS.some((root) => isWithin(realPath, root))) {
			return { kind: "refused", realPath, reason: "target is on a pseudo filesystem" };
		}
		stats = (policy.stat ?? statSync)(realPath);
	} catch {
		return { kind: "missing" };
	}
	if (!stats.isFile()) return { kind: "refused", realPath, reason: "target is not a regular file" };
	if (isWithin(realPath, realRoot(rootDir))) return { kind: "followed", realPath };
	if (policy.uid === undefined) return { kind: "refused", realPath, reason: "target ownership cannot be verified" };
	if (stats.uid !== policy.uid) return { kind: "refused", realPath, reason: "target is owned by another user" };
	if ((stats.mode & 0o022) !== 0) return { kind: "refused", realPath, reason: "target is group- or world-writable" };
	return { kind: "followed", realPath };
}

/**
 * Per-target bookkeeping for followed config-file links: which link points
 * where, which target directories are subscribed, and which refusals were
 * already reported. The follow decision itself is recomputed on every scan.
 */
export class ConfigFileLinkTracker {
	readonly #rootDir: string;
	readonly #policy: ConfigFileLinkPolicy;
	readonly #onRefused: (linkPath: string, realPath: string, reason: string) => void;
	readonly #reported = new Set<string>();
	readonly #subscriptions = new Map<string, () => void>();

	constructor(
		rootDir: string,
		policy: ConfigFileLinkPolicy,
		onRefused: (linkPath: string, realPath: string, reason: string) => void,
	) {
		this.#rootDir = rootDir;
		this.#policy = policy;
		this.#onRefused = onRefused;
	}

	resolve(linkPath: string): string | undefined {
		const resolution = resolveConfigFileLink(linkPath, this.#rootDir, this.#policy);
		switch (resolution.kind) {
			case "followed":
				return resolution.realPath;
			case "missing":
				return undefined;
			case "refused": {
				const key = `${linkPath}\0${resolution.realPath}\0${resolution.reason}`;
				if (!this.#reported.has(key)) {
					this.#reported.add(key);
					this.#onRefused(linkPath, resolution.realPath, resolution.reason);
				}
				return undefined;
			}
		}
	}

	linksTo(links: ReadonlyMap<string, string>, directory: string, filename: string): string[] {
		return [...links]
			.filter(([, realPath]) => dirname(realPath) === directory && basename(realPath) === filename)
			.map(([linkPath]) => linkPath);
	}

	/** The root is skipped: the engine already watches it. */
	reconcile(
		links: ReadonlyMap<string, string>,
		subscribe: (directory: string) => (() => void) | undefined,
		release: (directory: string, unsubscribe: () => void) => void,
	): void {
		const wanted = new Set([...links.values()].map((realPath) => dirname(realPath)));
		wanted.delete(this.#rootDir);
		for (const [directory, unsubscribe] of [...this.#subscriptions]) {
			if (wanted.has(directory)) continue;
			this.#subscriptions.delete(directory);
			release(directory, unsubscribe);
		}
		for (const directory of wanted) {
			if (this.#subscriptions.has(directory)) continue;
			const unsubscribe = subscribe(directory);
			if (unsubscribe) this.#subscriptions.set(directory, unsubscribe);
		}
	}
}

function realRoot(rootDir: string): string {
	try {
		return realpathSync(rootDir);
	} catch {
		return rootDir;
	}
}

function isWithin(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}${sep}`);
}
