const HELPER_PROMISE_NAME_KEY = "senpi.helperPromiseName";
const HELPER_PROMISE_ENTRY_KEY = "senpi.helperPromiseEntry";
const MAX_CELL_END_NOTICE_BYTES = 300;
const MAX_SCAN_DEPTH = 4;

function helperNameSymbol() {
	return Symbol.for(HELPER_PROMISE_NAME_KEY);
}

function helperEntrySymbol() {
	return Symbol.for(HELPER_PROMISE_ENTRY_KEY);
}

export function isPromiseLike(value) {
	return (typeof value === "object" || typeof value === "function") && value !== null && typeof value.then === "function";
}

function helperPromiseName(value) {
	if (!isPromiseLike(value)) return undefined;
	const name = value[helperNameSymbol()];
	return typeof name === "string" ? name : undefined;
}

export function markPromiseNoticed(value) {
	if (!isPromiseLike(value)) return;
	const entry = value[helperEntrySymbol()];
	if (entry && typeof entry === "object") entry.noticed = true;
}

export function promisePlaceholder(value) {
	const name = helperPromiseName(value);
	return name === undefined
		? "[un-awaited Promise: use `await` to capture its value]"
		: `[un-awaited Promise from ${name}(): use \`await ${name}(...)\` to capture its value]`;
}

export function markValuePromisesNoticed(value) {
	for (const found of collectPromises(value, MAX_SCAN_DEPTH)) markPromiseNoticed(found);
}

class TrackedHelperPromise extends Promise {
	static get [Symbol.species]() {
		return Promise;
	}

	get [Symbol.toStringTag]() {
		return "Promise";
	}

	constructor(executor, entry) {
		super(executor);
		Object.defineProperty(this, helperNameSymbol(), { value: entry.name, configurable: true });
		Object.defineProperty(this, helperEntrySymbol(), { value: entry, configurable: true });
	}

	// oxlint-disable-next-line unicorn/no-thenable -- Promise subclass overrides then() so await marks the helper Promise consumed.
	then(onFulfilled, onRejected) {
		const entry = this[helperEntrySymbol()];
		if (entry && typeof entry === "object") entry.consumed = true;
		return super.then(onFulfilled, onRejected);
	}
}

export function createCellPromiseTracker() {
	const entries = [];

	return {
		track(helperName, run) {
			const entry = { name: helperName, consumed: false, noticed: false };
			let inner;
			try {
				inner = Promise.resolve(run());
			} catch (error) {
				inner = Promise.reject(error);
			}
			const tracked = new TrackedHelperPromise((resolve, reject) => {
				inner.then(resolve, reject);
			}, entry);
			entries.push(entry);
			return tracked;
		},

		formatLoggedNotice(values) {
			const found = [];
			for (const value of values) found.push(...collectPromises(value, MAX_SCAN_DEPTH));
			if (found.length === 0) return undefined;
			const names = uniqueHelperNames(found);
			for (const promise of found) markPromiseNoticed(promise);
			if (names.length === 0) {
				return "[eval] Un-awaited Promise logged before resolution; use `await` to capture its value.\n";
			}
			const list = formatHelperList(names, 3);
			return `[eval] Un-awaited Promise from ${list} logged before resolution; use \`await ${names[0]}(...)\` to capture its value.\n`;
		},

		formatDisplayNotice(value) {
			markPromiseNoticed(value);
			const name = helperPromiseName(value);
			return name === undefined
				? "[eval] display() received an un-awaited Promise; use `display(await ...)` instead.\n"
				: `[eval] display() received an un-awaited Promise from ${name}(); use \`display(await ${name}(...))\` instead.\n`;
		},

		finishCellNotice() {
			const unawaited = entries.filter((entry) => !entry.consumed && !entry.noticed);
			if (unawaited.length === 0) return undefined;
			const names = [];
			for (const entry of unawaited) {
				if (!names.includes(entry.name)) names.push(entry.name);
			}
			const list = formatHelperList(names, 3);
			const full = `[eval] Helper Promise from ${list} was neither awaited nor returned before cell end; use \`await\` to capture its result.\n`;
			if (Buffer.byteLength(full, "utf8") <= MAX_CELL_END_NOTICE_BYTES) return full;
			return `[eval] Un-awaited helper Promise (${names.length}) left at cell end; use \`await\`.\n`;
		},
	};
}

function collectPromises(root, maxDepth) {
	const found = [];
	const seen = new Set();
	function walk(value, depth) {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
		if (isPromiseLike(value)) {
			found.push(value);
			return;
		}
		if (depth >= maxDepth || seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) walk(item, depth + 1);
			return;
		}
		if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return;
		for (const item of Object.values(value)) walk(item, depth + 1);
	}
	walk(root, 0);
	return found;
}

function uniqueHelperNames(promises) {
	const names = [];
	for (const promise of promises) {
		const name = helperPromiseName(promise);
		if (name !== undefined && !names.includes(name)) names.push(name);
	}
	return names;
}

function formatHelperList(names, limit) {
	const shown = names.slice(0, limit).map((name) => `${name}()`);
	const extra = names.length - shown.length;
	return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}
