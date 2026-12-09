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
/** device -> whether its stat attributes reflect every write (false on NFS and FUSE, senpi#6261). */
const trustAttributesByDevice = new Map<bigint, boolean>();

function canRememberIdentity(file: string, device: bigint): boolean {
	const cached = trustAttributesByDevice.get(device);
	if (cached !== undefined) return cached;
	try {
		const { type } = statfsSync(file);
		// NFS_SUPER_MAGIC and FUSE_SUPER_MAGIC: on these mounts stat can remain stale after a remote write.
		const trusted = type !== 0x6969 && type !== 0x65735546;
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
