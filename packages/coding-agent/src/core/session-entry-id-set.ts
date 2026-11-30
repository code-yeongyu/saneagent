/**
 * A set of ids a long session accumulates by the hundred thousand (senpi#7775, senpi#7784), kept as sorted 53-bit
 * hashes (8 bytes each) instead of strings: the ids a session's file holds but its mirror does not, and the delivery
 * tickets whose custody closed. A hash collision only makes an id count as present, with odds of about one in 2^53 per
 * id held: a fresh entry id then counts as taken (the generator draws another), a label target as present, and an
 * unknown ticket as closed (either refuses the send).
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
		const [found] = this.find(hash53(id));
		return found;
	}

	add(id: string): void {
		const hash = hash53(id);
		const [found, at] = this.find(hash);
		if (found) return;
		const grown = new Float64Array(this.hashes.length + 1);
		grown.set(this.hashes.subarray(0, at));
		grown[at] = hash;
		grown.set(this.hashes.subarray(at), at + 1);
		this.hashes = grown;
	}

	delete(id: string): void {
		const [found, at] = this.find(hash53(id));
		if (!found) return;
		const shrunk = new Float64Array(this.hashes.length - 1);
		shrunk.set(this.hashes.subarray(0, at));
		shrunk.set(this.hashes.subarray(at + 1), at);
		this.hashes = shrunk;
	}

	addAll(ids: Iterable<string>): void {
		const added = Float64Array.from(ids, hash53);
		if (added.length === 0) return;
		const merged = new Float64Array(this.hashes.length + added.length);
		merged.set(this.hashes);
		merged.set(added, this.hashes.length);
		this.hashes = merged.sort();
	}

	copy(): EntryIdSet {
		const copied = new EntryIdSet();
		copied.hashes = this.hashes.slice();
		return copied;
	}

	clear(): void {
		this.hashes = new Float64Array(0);
	}

	/** Whether `hash` is held, and the index it sits at or would be inserted at. */
	private find(hash: number): readonly [boolean, number] {
		let low = 0;
		let high = this.hashes.length - 1;
		while (low <= high) {
			const middle = (low + high) >>> 1;
			const value = this.hashes[middle] ?? 0;
			if (value === hash) return [true, middle];
			if (value < hash) low = middle + 1;
			else high = middle - 1;
		}
		return [false, low];
	}
}
