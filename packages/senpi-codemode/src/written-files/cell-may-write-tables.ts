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
		case "write":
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

export function isUnsafeJsMethod(name: string): boolean {
	switch (name) {
		case "write":
		case "writer":
		case "writeFile":
		case "writeFileSync":
		case "appendFile":
		case "appendFileSync":
		case "createWriteStream":
		case "unlink":
		case "unlinkSync":
		case "rm":
		case "rmSync":
		case "rmdir":
		case "rmdirSync":
		case "rename":
		case "renameSync":
		case "copyFile":
		case "copyFileSync":
		case "cp":
		case "cpSync":
		case "mkdir":
		case "mkdirSync":
		case "mkdtemp":
		case "mkdtempSync":
		case "truncate":
		case "truncateSync":
		case "symlink":
		case "symlinkSync":
		case "link":
		case "linkSync":
		case "open":
		case "openSync":
		case "chmod":
		case "chmodSync":
		case "chown":
		case "chownSync":
		case "utimes":
		case "utimesSync":
		case "spawn":
		case "spawnSync":
		case "exec":
		case "execSync":
		case "execFile":
		case "execFileSync":
		case "fork":
		case "getBuiltinModule":
		case "dlopen":
		case "binding":
		case "outputFile":
		case "outputFileSync":
			return true;
		default:
			return false;
	}
}
