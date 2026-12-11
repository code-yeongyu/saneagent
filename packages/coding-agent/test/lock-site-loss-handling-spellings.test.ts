import { describe, expect, it } from "vitest";
import { lockSiteProblems } from "./support/lock-site-scan.ts";

// senpi#8321, senpi#8443: onLost is judged by its value, and every reference to lockWithLossHandling is a direct call,
// however the call, the option or the reference is spelled.
const file = "src/store.ts";
const unlisted = [`${file}#save: lock call without onLost is not an allowlisted site`];
const notDirect = `${file}: uses lockWithLossHandling other than as a direct call`;
const inSave = (call: string) => `export async function save(path: string): Promise<void> {\n\tawait ${call};\n}\n`;
const problems = (source: string) => lockSiteProblems(new Map([[file, source]]), {});

describe("lock calls are found however they are spelled", () => {
	it.each([
		["onLost: undefined", "{ onLost: undefined }"],
		["onLost: null", "{ onLost: null }"],
		["onLost: void 0", "{ onLost: void 0 }"],
		["a spread after onLost", "{ onLost: stop, ...options }"],
		["a computed onLost key", '{ ["onLost"]: stop }'],
		// #8443: a wrapper or an operator around an absent value still leaves the lock without a handler.
		["onLost: (undefined)", "{ onLost: (undefined) }"],
		["onLost: (void 0)", "{ onLost: (void 0) }"],
		["onLost: ((null))", "{ onLost: ((null)) }"],
		["onLost: undefined as never", "{ onLost: undefined as never }"],
		["onLost: undefined as any", "{ onLost: undefined as any }"],
		["onLost: undefined!", "{ onLost: undefined! }"],
		["onLost: undefined satisfies unknown", "{ onLost: undefined satisfies unknown }"],
		["onLost: <never>undefined", "{ onLost: <never>undefined }"],
		["onLost: (void 0 as any)!", "{ onLost: (void 0 as any)! }"],
		["a ternary that can yield undefined", "{ onLost: armed ? stop : undefined }"],
		["a ternary that can yield null", "{ onLost: armed ? null : stop }"],
		["a && that can yield undefined", "{ onLost: armed && undefined }"],
		["a ?? whose fallback is undefined", "{ onLost: handler ?? undefined }"],
		["a sequence ending in undefined", "{ onLost: (stop, undefined) }"],
	])("RED: a lock call with %s needs an allowlisted site", (_name, options) => {
		expect(problems(inSave(`lockWithLossHandling(path, ${options})`))).toEqual(unlisted);
	});

	it("RED: a call through an escaped identifier is found", () => {
		expect(problems(inSave("lockWith\\u004cossHandling(path, {})"))).toEqual(unlisted);
	});

	it.each([
		[
			"an aliased import",
			`import { lockWithLossHandling as l } from "./file-lock.ts";\n${inSave("l(path, {})")}`,
			`${file}: imports lockWithLossHandling under another name`,
		],
		["an alias binding", `const l = lockWithLossHandling;\n${inSave("l(path, {})")}`, notDirect],
		["a .call(", inSave("lockWithLossHandling.call(undefined, path, {})"), notDirect],
		["a namespace member", inSave("fileLock.lockWithLossHandling(path, {})"), notDirect],
	])("RED: %s of lockWithLossHandling fails", (_name, source, expected) => {
		expect(problems(source)).toEqual([expected]);
	});

	// #8443: a destructuring pattern names the function as a key, then calls it under the local name.
	it.each([
		[
			"a destructuring rename of a dynamic import",
			'const { lockWithLossHandling: l } = await import("./file-lock.ts");',
		],
		["a destructuring rename of a module binding", "const { lockWithLossHandling: l } = fileLock;"],
		["a string-keyed destructuring rename", 'const { "lockWithLossHandling": l } = fileLock;'],
		["a computed destructuring rename", 'const { ["lockWith" + "LossHandling"]: l } = fileLock;'],
		["a destructuring assignment", "let l; ({ lockWithLossHandling: l } = fileLock);"],
		["a nested destructuring rename", "const { mod: { lockWithLossHandling: l } } = fileLock;"],
		["a parameter destructuring rename", "const run = ({ lockWithLossHandling: l }: typeof fileLock) => l;"],
	])("RED: %s fails", (_name, binding) => {
		expect(problems(`${binding}\n${inSave("l(path, {})")}`)).toEqual([notDirect]);
	});

	// #8443: a member read by a string key names the function by value, whatever escapes or joins spell it.
	it.each([
		["a string-keyed member", 'fileLock["lockWithLossHandling"](path, {})'],
		["a single-quoted string-keyed member", "fileLock['lockWithLossHandling'](path, {})"],
		["a unicode-escaped string-keyed member", 'fileLock["lockWith\\u004cossHandling"](path, {})'],
		["a hex-escaped string-keyed member", 'fileLock["lockWith\\x4cossHandling"](path, {})'],
		["a joined string-keyed member", 'fileLock["lockWith" + "LossHandling"](path, {})'],
		// oxlint-disable-next-line eslint/no-template-curly-in-string -- scanner input: the source text of a template.
		["a template-keyed member", 'fileLock[`lockWith${"Loss"}Handling`](path, {})'],
		["an optional string-keyed member", 'fileLock?.["lockWithLossHandling"](path, {})'],
		["a wrapped string key", 'fileLock[("lockWithLossHandling" as const)](path, {})'],
		["a Reflect.get by name", 'Reflect.get(fileLock, "lockWithLossHandling")(path, {})'],
	])("RED: %s fails", (_name, call) => {
		expect(problems(inSave(call))).toEqual([notDirect]);
	});

	it("a plain import, a type import, a property and a message naming lockWithLossHandling raise nothing", () => {
		const source = [
			'import { type HeldFileLock, lockWithLossHandling } from "./file-lock.ts";',
			"const names = { lockWithLossHandling: 1 };",
			'const quoted = { "lockWithLossHandling": 1 };',
			'const message = "lockWithLossHandling failed";',
			"const { other: renamed } = fileLock;",
			inSave("lockWithLossHandling(path, { onLost: stop })"),
			inSave("lockWithLossHandling(path, { onLost: armed ? stop : abort })"),
			inSave("lockWithLossHandling(path, { onLost: (stop) })"),
		].join("\n");
		expect(problems(source)).toEqual([]);
	});
});
