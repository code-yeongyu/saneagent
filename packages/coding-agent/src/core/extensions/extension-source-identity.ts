/**
 * Which extension sources are provably unchanged, without hashing them. A source's stat identity (device, inode,
 * size, mtime and ctime) read BEFORE its content, paired with that content's digest, proves the file still holds that
 * content while the identity is the same: any write moves ctime. The importer and the module-generation cache share
 * the proof, so a source is hashed at most once per change (senpi#3726).
 */
import { createHash } from "node:crypto";
import { readFileSync, statfsSync, statSync } from "node:fs";

/** A timestamp younger than this may still be followed by a same-tick write that leaves it unchanged. */
const RACY_TIMESTAMP_MS = 2_000;

export type SourceIdentity = { readonly key: string; readonly stable: boolean };

/** file -> `<fingerprint>\0<stat identity>` it was last proven to hold. */
const verifiedSources = new Map<string, string>();
/** device -> whether its stat attributes reflect every write (false on NFS, FUSE and unknown mounts, senpi#6261). */
const trustAttributesByDevice = new Map<bigint, boolean>();

/**
 * Linux superblock magic numbers of local filesystems, whose stat attributes change with every write: ext2/3/4, xfs,
 * btrfs, tmpfs, ramfs, overlayfs, zfs, f2fs and bcachefs. Anything else (NFS, FUSE, SMB, an unknown or zeroed type)
 * can serve cached attributes after a remote write, so it is not trusted.
 */
const LOCAL_LINUX_FILESYSTEMS = new Set([
	0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x858458f6, 0x794c7630, 0x2fc12fc1, 0xf2f52010, 0xca451a4e,
]);

/**
 * Whether a filesystem's stat attributes can stand in for its bytes. Only Linux reports a stable filesystem kind
 * (the superblock magic); elsewhere `statfs` type values are platform-specific or zeroed (libuv zeroes unsupported
 * fields), so nothing is trusted and every lookup re-hashes the source (senpi#6261).
 */
export function attributesReflectWrites(platform: NodeJS.Platform, type: number): boolean {
	return platform === "linux" && LOCAL_LINUX_FILESYSTEMS.has(type);
}

function canRememberIdentity(file: string, device: bigint): boolean {
	const cached = trustAttributesByDevice.get(device);
	if (cached !== undefined) return cached;
	try {
		const trusted = attributesReflectWrites(process.platform, statfsSync(file).type);
		trustAttributesByDevice.set(device, trusted);
		return trusted;
	} catch {
		// A failed mount probe isn't proof that stat is authoritative. Revalidate bytes on this lookup.
		return false;
	}
}

export function sourceFingerprint(source: string): string {
	return createHash("sha256").update(source).digest("hex");
}

/**
 * Stat identity, or undefined when the file is gone; not `stable` while too recently modified to be remembered, or
 * on a filesystem whose attributes can stay stale after a remote write.
 */
export function sourceIdentityOf(file: string): SourceIdentity | undefined {
	try {
		const stats = statSync(file, { bigint: true });
		const newest = Number((stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs) / 1_000_000n);
		return {
			key: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
			stable: Date.now() - newest > RACY_TIMESTAMP_MS && canRememberIdentity(file, stats.dev),
		};
	} catch {
		return undefined;
	}
}

/** Remembers that `file` held `fingerprint` under `identity`, read before the content; a racy identity is not kept. */
export function rememberSource(file: string, fingerprint: string, identity: SourceIdentity | undefined): void {
	if (identity?.stable) verifiedSources.set(file, `${fingerprint}\0${identity.key}`);
	else verifiedSources.delete(file);
}

export function sourceUnchanged(file: string, fingerprint: string): boolean {
	const identity = sourceIdentityOf(file);
	if (identity === undefined) return false;
	if (verifiedSources.get(file) === `${fingerprint}\0${identity.key}`) return true;
	let current: string;
	try {
		current = sourceFingerprint(readFileSync(file, "utf8"));
	} catch {
		return false;
	}
	if (current !== fingerprint) return false;
	// The identity was read BEFORE the hash: a write landing in between moves it, so the next lookup re-hashes.
	rememberSource(file, fingerprint, identity);
	return true;
}

export function forgetVerifiedSources(): void {
	verifiedSources.clear();
	trustAttributesByDevice.clear();
}
