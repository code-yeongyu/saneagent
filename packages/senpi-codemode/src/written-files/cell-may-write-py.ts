import { isSafeToolName } from "./cell-may-write-tables.ts";

function isSafePyCallable(name: string): boolean {
	switch (name) {
		case "print":
		case "display":
		case "log":
		case "phase":
		case "read":
		case "env":
		case "output":
		case "tool_schema":
		case "parallel":
		case "pipeline":
		case "wait":
		case "handle":
		case "completion":
		case "len":
		case "str":
		case "int":
		case "float":
		case "bool":
		case "list":
		case "dict":
		case "set":
		case "tuple":
		case "range":
		case "enumerate":
		case "zip":
		case "map":
		case "filter":
		case "sorted":
		case "reversed":
		case "min":
		case "max":
		case "sum":
		case "any":
		case "all":
		case "abs":
		case "round":
		case "isinstance":
		case "type":
		case "repr":
		case "chr":
		case "ord":
		case "hex":
		case "bin":
		case "oct":
		case "pow":
		case "divmod":
		case "hash":
		case "frozenset":
		case "bytes":
		case "bytearray":
		case "slice":
		case "iter":
		case "next":
			return true;
		default:
			return false;
	}
}

function isSafePyModule(name: string): boolean {
	switch (name) {
		case "json":
		case "re":
		case "math":
		case "statistics":
		case "collections":
		case "itertools":
		case "functools":
		case "datetime":
		case "time":
		case "typing":
		case "dataclasses":
		case "enum":
		case "decimal":
		case "fractions":
		case "hashlib":
		case "base64":
		case "difflib":
		case "textwrap":
		case "string":
		case "csv":
		case "bisect":
		case "heapq":
		case "copy":
		case "pprint":
		case "uuid":
			return true;
		default:
			return false;
	}
}

function isPyKeyword(name: string): boolean {
	switch (name) {
		case "def":
		case "class":
		case "if":
		case "elif":
		case "while":
		case "for":
		case "return":
		case "assert":
		case "not":
		case "and":
		case "or":
		case "in":
		case "lambda":
			return true;
		default:
			return false;
	}
}

function isSafePyMethod(name: string): boolean {
	switch (name) {
		case "split":
		case "splitlines":
		case "strip":
		case "lstrip":
		case "rstrip":
		case "join":
		case "lower":
		case "upper":
		case "startswith":
		case "endswith":
		case "find":
		case "count":
		case "items":
		case "keys":
		case "values":
		case "get":
		case "append":
		case "extend":
		case "sort":
		case "index":
		case "format":
		case "encode":
		case "decode":
		case "loads":
		case "dumps":
		case "match":
		case "search":
		case "findall":
		case "sub":
		case "group":
		case "groups":
			return true;
		default:
			return false;
	}
}

function hasUnsafeShellOrMagic(code: string): boolean {
	for (const line of code.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		if (trimmed.startsWith("!") || trimmed.startsWith("%")) return true;
		if (/=\s*!/u.test(trimmed)) return true;
	}
	return false;
}

export function pyMayWrite(code: string, isolated: boolean): boolean {
	if (!isolated && hasUnsafeShellOrMagic(code)) return true;
	if (/(?<![A-Za-z0-9_])[fFrRbBuU]*[fF](?:"""|'''|"|')/u.test(code)) return true;
	const stripped = code
		.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/gu, '""')
		.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gu, '""')
		.replace(/#[^\n]*/gu, "");
	const localDefs = new Set<string>();
	for (const match of stripped.matchAll(/\bdef\s+([A-Za-z_]\w*)/gu)) {
		if (match[1] !== undefined) localDefs.add(match[1]);
	}
	if (!isolated) {
		let matchedImports = 0;
		for (const match of stripped.matchAll(/(?:^|[;\n])\s*import\s+([^;\n]+)/gu)) {
			matchedImports += 1;
			for (const part of (match[1] ?? "").split(",")) {
				const mod = part.trim().split(/\s+/u)[0]?.split(".")[0] ?? "";
				if (mod !== "" && !isSafePyModule(mod)) return true;
			}
		}
		for (const match of stripped.matchAll(/(?:^|[;\n])\s*from\s+([A-Za-z_][\w.]*)\s+import\b/gu)) {
			matchedImports += 1;
			const mod = (match[1] ?? "").split(".")[0] ?? "";
			if (mod !== "" && !isSafePyModule(mod)) return true;
		}
		const totalImportKeywords = stripped.match(/\bimport\b/gu)?.length ?? 0;
		if (totalImportKeywords !== matchedImports) return true;
	}
	if (/\btool\s*\[/u.test(stripped)) return true;
	for (const match of stripped.matchAll(/(?<![.\w])tool\b(?!\.[A-Za-z_]\w*\s*\()/gu)) {
		if (match[0] !== undefined) return true;
	}
	for (const match of stripped.matchAll(/\btool\.([A-Za-z_]\w*)\s*\(/gu)) {
		if (!isSafeToolName(match[1] ?? "")) return true;
	}
	if (isolated) return /\bagent\s*\(/u.test(stripped);
	for (const match of stripped.matchAll(/([A-Za-z_]\w*)?\.([A-Za-z_]\w*)\s*\(/gu)) {
		const receiver = match[1] ?? "";
		const method = match[2] ?? "";
		if (receiver === "tool" && isSafeToolName(method)) continue;
		if (!isSafePyMethod(method)) return true;
	}
	for (const match of stripped.matchAll(/(?<![.\w])([A-Za-z_]\w*)\s*\(/gu)) {
		const name = match[1] ?? "";
		if (isPyKeyword(name)) continue;
		if (!isSafePyCallable(name) && !localDefs.has(name)) return true;
	}
	return false;
}
