import type { ChildProcess } from "node:child_process";
import { promisify } from "node:util";

/**
 * Node's `exec` / `execFile` carry a `util.promisify.custom` that resolves `{ stdout, stderr }`; a gated replacement
 * must too, or `promisify(exec)` silently resolves the stdout string alone. It calls the gated function, so the promised
 * form passes the barrier like the callback form, and like Node it rejects with `stdout`/`stderr` on the error and
 * exposes the process as `.child`.
 */
export function withPromisified<F extends (...args: never[]) => ChildProcess>(gated: F): F {
	const promised = (...args: unknown[]) => {
		let child: ChildProcess | undefined;
		const result = new Promise<{ stdout: unknown; stderr: unknown }>((resolve, reject) => {
			child = Reflect.apply(gated, undefined, [
				...args,
				(error: Error | null, stdout: unknown, stderr: unknown) =>
					error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
			]);
		});
		return Object.assign(result, { child });
	};
	Object.defineProperty(gated, promisify.custom, { value: promised });
	return gated;
}
