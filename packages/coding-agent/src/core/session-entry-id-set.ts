/**
 * The ids of entries a session's file holds but its mirror does not (senpi#7775). A new entry must not reuse one: a
 * reused id turns the file's parent chain into a cycle. A long session's file holds hundreds of thousands of ids, so
 * they are kept as sorted 53-bit hashes (8 bytes each) instead of strings. A hash collision only makes a fresh id
 * count as taken (the generator draws another one) or a label target count as present, with odds of about one in
 * 2^53 per id held.
 */

const FNV_PRIME = 0x01000193;

function hash53(id: string): number {
	let high = 0x811c9dc5;
	let low = 0x050c5d1f;
	for (let index = 0; index < id.length; index++) {
		const code = id.charCodeAt(index);
		high = Math.imul(high ^ code, FNV_PRIME);
		low = Math.imul(low ^ code, FNV_PRIME);
	}
	return (high >>> 0) * 2 ** 21 + ((low >>> 0) >>> 11);
}

export class EntryIdSet {
	private hashes = new Float64Array(0);

	has(id: string): boolean {
		const wanted = hash53(id);
		let low = 0;
		let high = this.hashes.length - 1;
		while (low <= high) {
			const middle = (low + high) >>> 1;
			const value = this.hashes[middle] ?? 0;
			if (value === wanted) return true;
			if (value < wanted) low = middle + 1;
			else high = middle - 1;
		}
		return false;
	}

	addAll(ids: Iterable<string>): void {
		const added = Float64Array.from(ids, hash53);
		if (added.length === 0) return;
		const merged = new Float64Array(this.hashes.length + added.length);
		merged.set(this.hashes);
		merged.set(added, this.hashes.length);
		this.hashes = merged.sort();
	}

	clear(): void {
		this.hashes = new Float64Array(0);
	}
}
