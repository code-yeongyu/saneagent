import { isSafeToolName } from "./cell-may-write-tables.ts";

function isSafePyCallable(name: string): boolean {
	switch (name) {
		case "print":
		case "display":
		case "log":
		case "phase":
		case "read":
		case "write":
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

function isUnsafePyMethod(name: string): boolean {
	switch (name) {
		case "write":
		case "write_text":
		case "write_bytes":
		case "writelines":
		case "mkdir":
		case "unlink":
		case "rmdir":
		case "rename":
		case "replace":
		case "touch":
		case "symlink_to":
		case "hardlink_to":
		case "save":
		case "dump":
			return true;
		default:
			return name.startsWith("to_");
	}
}

export function pyMayWrite(code: string, isolated: boolean): boolean {
	const stripped = code
		.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/gu, '""')
		.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gu, '""')
		.replace(/#[^\n]*/gu, "");
	const localDefs = new Set<string>();
	for (const match of stripped.matchAll(/\bdef\s+([A-Za-z_]\w*)/gu)) {
		if (match[1] !== undefined) localDefs.add(match[1]);
	}
	if (!isolated) {
		for (const match of stripped.matchAll(/^\s*import\s+([^\n;#]+)/gmu)) {
			for (const part of (match[1] ?? "").split(",")) {
				const mod = part.trim().split(/\s+/u)[0]?.split(".")[0] ?? "";
				if (mod !== "" && !isSafePyModule(mod)) return true;
			}
		}
		for (const match of stripped.matchAll(/^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/gmu)) {
			const mod = (match[1] ?? "").split(".")[0] ?? "";
			if (mod !== "" && !isSafePyModule(mod)) return true;
		}
	}
	for (const match of stripped.matchAll(/\btool\.([A-Za-z_]\w*)\s*\(/gu)) {
		if (!isSafeToolName(match[1] ?? "")) return true;
	}
	if (/\btool\s*\[/u.test(stripped)) return true;
	if (isolated) return /\bagent\s*\(/u.test(stripped);
	for (const match of stripped.matchAll(/\.([A-Za-z_]\w*)\s*\(/gu)) {
		if (isUnsafePyMethod(match[1] ?? "")) return true;
	}
	for (const match of stripped.matchAll(/(?<![.\w])([A-Za-z_]\w*)\s*\(/gu)) {
		const name = match[1] ?? "";
		if (isPyKeyword(name)) continue;
		if (!isSafePyCallable(name) && !localDefs.has(name)) return true;
	}
	return false;
}
