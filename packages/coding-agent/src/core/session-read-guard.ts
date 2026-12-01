/**
 * Named failure for synchronous use of the async session reads (senpi#7941). A caller written for the synchronous Pi
 * API iterates the Promise a read returns, or reads `.length`, `.filter` or a field of it, and used to fail with an
 * anonymous `TypeError: {} is not iterable` (or silently read `undefined`). The read still returns a native Promise, so
 * `await` and its ordering are unchanged; only the members of the resolved value throw `SessionReadNotAwaitedError`
 * when a caller reaches for them on the Promise itself.
 */

import { SessionReadNotAwaitedError } from "./session-read-errors.ts";

const RECORD_FIELDS = ["type", "id", "parentId", "timestamp", "message", "messages", "thinkingLevel", "model"];

const RESULT_MEMBERS: readonly PropertyKey[] = [
	Symbol.iterator,
	...new Set(
		[...Object.getOwnPropertyNames(Array.prototype), ...Object.getOwnPropertyNames(Map.prototype), ...RECORD_FIELDS].filter(
			(name) => !(name in Promise.prototype),
		),
	),
];

function notAwaitedPrototype(method: string): object {
	const members: PropertyDescriptorMap = {};
	const fail = (): never => {
		throw new SessionReadNotAwaitedError(method);
	};
	for (const key of RESULT_MEMBERS) members[key] = { get: fail };
	return Object.create(Promise.prototype, members);
}

/** Wraps each named async read of `prototype` so the Promise it returns fails by name on synchronous use. */
export function guardAsyncReads<T extends object>(prototype: T, methods: readonly (keyof T & string)[]): void {
	for (const method of methods) {
		const read: unknown = prototype[method];
		if (typeof read !== "function") throw new Error(`guardAsyncReads: ${method} is not a method`);
		const notAwaited = notAwaitedPrototype(method);
		Object.defineProperty(prototype, method, {
			configurable: true,
			writable: true,
			value(this: T, ...args: unknown[]): unknown {
				const pending: unknown = read.apply(this, args);
				if (pending instanceof Promise) Object.setPrototypeOf(pending, notAwaited);
				return pending;
			},
		});
	}
}
