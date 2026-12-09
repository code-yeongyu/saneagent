export function isSafeToolName(name: string): boolean {
	switch (name) {
		case "read":
		case "grep":
		case "glob":
		case "find":
		case "ls":
		case "todo":
		case "web_search":
		case "webfetch":
		case "bash_output":
		case "task_output":
		case "mcp_list_resources":
		case "mcp_list_resource_templates":
		case "mcp_read_resource":
		case "tool_search":
		case "write":
		case "edit":
			return true;
		default:
			return false;
	}
}

export function isSafeJsCallable(name: string): boolean {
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
		case "parseInt":
		case "parseFloat":
		case "isNaN":
		case "isFinite":
		case "Number":
		case "String":
		case "Boolean":
		case "BigInt":
		case "Symbol":
		case "Array":
		case "Object":
		case "Map":
		case "Set":
		case "WeakMap":
		case "WeakSet":
		case "Date":
		case "RegExp":
		case "Error":
		case "TypeError":
		case "RangeError":
		case "SyntaxError":
		case "JSON":
		case "Math":
		case "Promise":
		case "URL":
		case "URLSearchParams":
		case "TextEncoder":
		case "TextDecoder":
		case "Uint8Array":
		case "Int8Array":
		case "Int32Array":
		case "Float64Array":
		case "ArrayBuffer":
		case "DataView":
		case "Buffer":
		case "structuredClone":
		case "encodeURI":
		case "encodeURIComponent":
		case "decodeURI":
		case "decodeURIComponent":
		case "atob":
		case "btoa":
		case "setTimeout":
		case "clearTimeout":
		case "queueMicrotask":
			return true;
		default:
			return false;
	}
}

export function isSafeJsModule(name: string): boolean {
	switch (name) {
		case "path":
		case "node:path":
		case "url":
		case "node:url":
		case "crypto":
		case "node:crypto":
		case "util":
		case "node:util":
		case "buffer":
		case "node:buffer":
		case "querystring":
		case "node:querystring":
		case "string_decoder":
		case "node:string_decoder":
		case "zlib":
		case "node:zlib":
		case "assert":
		case "node:assert":
		case "timers":
		case "node:timers":
		case "timers/promises":
		case "node:timers/promises":
			return true;
		default:
			return false;
	}
}

export function isSafeJsMethod(name: string): boolean {
	switch (name) {
		case "split":
		case "slice":
		case "trim":
		case "trimStart":
		case "trimEnd":
		case "toLowerCase":
		case "toUpperCase":
		case "includes":
		case "startsWith":
		case "endsWith":
		case "indexOf":
		case "lastIndexOf":
		case "replace":
		case "replaceAll":
		case "match":
		case "matchAll":
		case "padStart":
		case "padEnd":
		case "repeat":
		case "charAt":
		case "charCodeAt":
		case "map":
		case "filter":
		case "reduce":
		case "reduceRight":
		case "forEach":
		case "find":
		case "findIndex":
		case "some":
		case "every":
		case "flat":
		case "flatMap":
		case "join":
		case "concat":
		case "sort":
		case "reverse":
		case "at":
		case "push":
		case "pop":
		case "shift":
		case "unshift":
		case "splice":
		case "entries":
		case "keys":
		case "values":
		case "has":
		case "get":
		case "set":
		case "stringify":
		case "parse":
		case "isArray":
		case "from":
		case "of":
		case "assign":
		case "freeze":
		case "fromEntries":
		case "log":
		case "info":
		case "warn":
		case "error":
		case "debug":
		case "dir":
		case "table":
		case "all":
		case "allSettled":
		case "race":
		case "any":
		case "resolve":
		case "reject":
		case "then":
		case "catch":
		case "finally":
		case "floor":
		case "ceil":
		case "round":
		case "max":
		case "min":
		case "abs":
		case "pow":
		case "sqrt":
		case "trunc":
		case "now":
		case "toISOString":
		case "getTime":
		case "test":
		case "toString":
		case "valueOf":
		case "toFixed":
		case "decode":
		case "encode":
		case "subarray":
			return true;
		default:
			return false;
	}
}

export function isRestrictedJsGlobal(name: string): boolean {
	switch (name) {
		case "Bun":
		case "globalThis":
		case "window":
		case "self":
		case "Reflect":
		case "process":
		case "Proxy":
		case "eval":
		case "Function":
		case "require":
			return true;
		default:
			return false;
	}
}
