import { describe, expect, it } from "vitest";
import { codeOnly } from "./support/js-literal-tokenizer.ts";
import { lockSiteProblems, referenceViolations, vendoredSelfContainedViolations } from "./support/lock-site-scan.ts";

// The lock-site scanners read source text through a tokenizer that must tell comments, strings, regex literals and
// divisions apart exactly as JavaScript does: a `/` misread either way turns a later `//` into a fake comment and
// hides the code after it from the scan (senpi#3796, senpi#4035).

const VALID = [
	'import lockfile from "proper-lockfile";',
	"export const save = (path: string) => lockfile.lock(path, { realpath: false, onCompromised: () => {} });",
	"",
].join("\n");
const IMPORT = 'import("../../../file-lock.ts");';
const IMPORT_FOUND = ["imports ../../../file-lock.ts"];

/** A division whose right side holds a string with `//`, then a forbidden import on the same line. */
const AFTER_DIVISION = `/ 2; const s = "a/b//c"; ${IMPORT}`;

describe("lock-site scan tokenizer", () => {
	// #4035 review (Kanye, review 6232476735): a `}` that closes an expression is an operand, so a `/` after it divides,
	// whatever line it is on. Each of these is detected at the parent revision and must stay detected.
	it.each([
		["an object literal, a newline, then division (the review's input)", `const q = {}\n ${AFTER_DIVISION}\n`],
		["an object literal, a line comment, a newline, then division", `const q = {} // note\n ${AFTER_DIVISION}\n`],
		["an object literal, a block comment, a newline, then division", `const q = {} /* note */\n ${AFTER_DIVISION}\n`],
		["an object literal, a newline inside a block comment, then division", `const q = {} /*\n*/ ${AFTER_DIVISION}\n`],
		[
			"an object literal holding a template, a newline, then division",
			`const q = { t: \`}\` }\n ${AFTER_DIVISION}\n`,
		],
		["a template, a newline, then division", `const q = \`\${{}}\`\n ${AFTER_DIVISION}\n`],
		["an object literal on the same line as the division", `const q = {} ${AFTER_DIVISION}\n`],
		[
			"non-ASCII text, an object literal, a newline, then division",
			`const k = "한글 ✓"; const q = {}\n ${AFTER_DIVISION}\n`,
		],
		["an object literal argument, a newline, then division", `f({}\n ${AFTER_DIVISION.replace("/ 2;", "/ 2);")}\n`],
		["return of an object literal, a newline, then division", `function f() {\n\treturn {}\n ${AFTER_DIVISION}\n}\n`],
		["yield of an object literal, a newline, then division", `function* g() {\n\tyield {}\n ${AFTER_DIVISION}\n}\n`],
		["a class expression, a newline, then division", `const C = class {}\n ${AFTER_DIVISION}\n`],
		["a function expression, a newline, then division", `const fn = function () {}\n ${AFTER_DIVISION}\n`],
		["an object literal, a semicolon, a newline, then a regex", `const q = {};\n/\\//.test(p); ${IMPORT}\n`],
		["return, a newline (ASI), then a regex", `function f() {\n\treturn\n/\\//.test(p); ${IMPORT}\n}\n`],
		["yield, then a regex", `function* g() {\n\tyield /\\//.test(p); ${IMPORT}\n}\n`],
	])("RED: an import after %s stays visible", (_name, hidden) => {
		expect(vendoredSelfContainedViolations(`${hidden}${VALID}`)).toEqual(IMPORT_FOUND);
	});

	it("RED: a proper-lockfile reference after an object literal, a newline and a division stays visible", () => {
		const hidden = `const q = {}\n / 2; const s = "a/b//c"; import("proper-lockfile");\n`;
		expect(referenceViolations(hidden, false)).toEqual(["references proper-lockfile"]);
	});

	// #4035 review: a division after a postfix ++/-- or a closing bracket is not a regex, so nothing after it is hidden.
	// #4035 item 4: a string or a keyword-named property is an operand too.
	it.each(["x++ / y", "x-- / y", "(x) / y", "x[0] / y", "x / y", '"a" / y', "obj.in / y"])(
		"RED: code after a division %s with a later // stays visible",
		(division) => {
			const hidden = `const q = ${division}; const s = "a/b//c"; ${IMPORT}\n`;
			expect(vendoredSelfContainedViolations(`${hidden}${VALID}`)).toEqual(IMPORT_FOUND);
		},
	);

	// #4035 item 4: a `}` that closes a block is followed by a statement, so a `/` after it opens a regex, on the same
	// line or the next one.
	it.each([
		["an if block, a newline", `if (a) {}\n/\\//.test(p); ${IMPORT}\n`],
		["an if block on the same line", `if (a) {} /\\//.test(p); ${IMPORT}\n`],
		["a function declaration, a newline", `function f() {}\n/\\//.test(p); ${IMPORT}\n`],
		["an arrow function body, a newline (ASI)", `const f = () => {}\n/\\//.test(p); ${IMPORT}\n`],
	])("RED: a // inside a regex after %s does not hide the code after it", (_name, hidden) => {
		expect(vendoredSelfContainedViolations(`${hidden}${VALID}`)).toEqual(IMPORT_FOUND);
	});

	it("RED: a /* inside a regular expression does not hide the code after it", () => {
		const hidden = `const pattern = /a\\/*x/;\n${IMPORT}\nconst end = 1; // */\n`;
		expect(vendoredSelfContainedViolations(`${hidden}${VALID}`)).toEqual(IMPORT_FOUND);
	});

	it("RED: a quote inside a regex in the onCompromised handler does not hide a later spread", () => {
		const call =
			"export const other = (path: string, o: object) => lockfile.lock(path, { onCompromised: (e: Error) => /'/.test(e.message), ...o, tag: 'x' });\n";
		expect(vendoredSelfContainedViolations(`${VALID}${call}`)).toEqual([
			"lockfile.lock( spreads options that can replace onCompromised",
		]);
	});

	// #4035 review follow-through: call arguments and write guards are read from code only, so a literal can neither
	// stretch a call past its `)` nor stand in for an option or a guard.
	it("RED: a parenthesis inside a regex does not stretch a lock call into the next call's onCompromised", () => {
		const calls = [
			"export const a = (path: string, x: string) => lockfile.lock(path, { realpath: /\\(/.test(x) });",
			"export const b = (path: string) => lockfile.lock(path, { onCompromised: () => {} });",
			"",
		].join("\n");
		expect(vendoredSelfContainedViolations(`${VALID}${calls}`)).toEqual([
			"lockfile.lock( without its own onCompromised",
		]);
	});

	it("RED: onLost and assertHeld() spelled inside strings count for nothing", () => {
		const file = "src/store.ts";
		const save = [
			"export async function save(path: string): Promise<void> {",
			'\tconst lock = await lockWithLossHandling(path, { tag: "onLost" });',
			'\tlog("lock.assertHeld()");',
			"\trenameSync(a, b);",
			"}",
			"",
		].join("\n");
		const sites = { [`${file}#save`]: { reason: "test", writes: [{ file, fn: "save", op: "renameSync(" }] } };
		expect(lockSiteProblems(new Map([[file, save]]), {})).toEqual([
			`${file}#save: lock call without onLost is not an allowlisted site`,
		]);
		expect(lockSiteProblems(new Map([[file, save]]), sites)).toEqual([
			`${file}#save -> ${file}#save renameSync(: write without its own assertHeld() before it`,
		]);
	});

	// senpi#8321: template text is a literal like string text; only its substitutions are code.
	it("RED: codeOnly blanks template text with its delimiters and keeps template substitutions", () => {
		// oxlint-disable-next-line eslint/no-template-curly-in-string -- scanner input: the source text of a template.
		const source = "const t = `onLost ( ${onLost} ...`;";
		expect(codeOnly(source)).toBe("const t =             onLost      ;");
	});

	it("RED: assertHeld() spelled inside a template counts for nothing", () => {
		const file = "src/store.ts";
		const save = [
			"export async function save(path: string): Promise<void> {",
			"\tconst lock = await lockWithLossHandling(path, { tag: `onLost` });",
			"\tlog(`lock.assertHeld()`);",
			"\trenameSync(a, b);",
			"}",
			"",
		].join("\n");
		const sites = { [`${file}#save`]: { reason: "test", writes: [{ file, fn: "save", op: "renameSync(" }] } };
		expect(lockSiteProblems(new Map([[file, save]]), {})).toEqual([
			`${file}#save: lock call without onLost is not an allowlisted site`,
		]);
		expect(lockSiteProblems(new Map([[file, save]]), sites)).toEqual([
			`${file}#save -> ${file}#save renameSync(: write without its own assertHeld() before it`,
		]);
	});

	it("regexes after blocks and divisions after expressions raise nothing by themselves", () => {
		const clean = [
			"if (a) {}",
			'/"/.test(p);',
			"function f() {}",
			"/'/.test(p);",
			"const q = {}",
			' / 2; const s = "a/b//c";',
			"const C = class {}",
			" / 2;",
			"",
		].join("\n");
		expect(vendoredSelfContainedViolations(`${clean}${VALID}`)).toEqual([]);
	});

	it("refuses to scan source it cannot tokenize instead of skipping part of it", () => {
		const broken = `const q = {\n / 2; ${IMPORT}\n`;
		expect(() => vendoredSelfContainedViolations(`${broken}${VALID}`)).toThrow(/cannot tokenize/);
		expect(() => referenceViolations(`${broken}import("proper-lockfile");\n`, false)).toThrow(/cannot tokenize/);
	});
});
