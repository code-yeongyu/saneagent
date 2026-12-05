// allow: SIZE_OK — private runtime state and installed globals must stay in one worker module.
import { pathToFileURL } from "node:url";
import { createCellRequire, createRequire } from "./worker-require.js";
import { createFileHelpers } from "./worker-file-helpers.js";
import { inspect } from "node:util";
import { encodeDisplayImage, resolveDisplayOps } from "./display-image.js";
import { redactImageValue } from "./image-payload-guard.js";
import { terminateProcessGroups, terminateProcessTrees } from "./process-tree.js";
import { awaitMaybePromise, indirectEval, wrapUserCode } from "./worker-indirect-eval.js";
import { installScopeHelper } from "./worker-scope.js";
import { INJECTED_GROUP } from "./worker-cwd.js";
import { installShellCapture } from "./worker-shell-capture.js";
import { bindKernelBun } from "./worker-webview.js";
import { createWorkpool } from "./workpool.js";
import { createHandleHelpers } from "./handles.js";
import { inKernelToolInvoke } from "./kernel-tools-context.js";
import { kernelToolError } from "./kernel-tools-errors.js";
import { createKernelToolRegistry, createToolNamespace } from "./kernel-tools-registry.js";
import { settleParallel } from "./parallel-settle.js";
import { createCellPromiseTracker, isPromiseLike, markPromiseNoticed, markValuePromisesNoticed, promisePlaceholder } from "./promise-tracker.js";

const PREPARED_CELL_PREFIX = "/*senpi:prepared-cell*/";
// One stable source URL for the loader/contribution prelude: a per-cell URL makes
// every cell a distinct eval source string, so the code cache gains one entry
// per cell for text that is identical until contributions change.
const PRELUDE_SOURCE_URL = "senpi:kernel-prelude";
// How long a child gets to honour SIGTERM before SIGKILL. Short, because the
// cell has already produced its value and the caller is waiting on settle.
const CHILD_TERMINATION_GRACE_MS = 1_000;

export class JsWorkerRuntime {
	#parallelPoolWidth;
	#files;
	#env = new Map();
	#hooks = null;
	#pendingDisplays = [];
	#children = new Set();
	// Groups the worker created for cell children (senpi#2995). A group outlives its leader, so a grandchild re-parented
	// to init is still found through it at retirement (senpi#3020).
	#ownedGroups = new Map();
	#childrenStopping;
	#shellWaits = new Set();
	#onChildEvent;
	#onShellWaitChange;
	#tools;
	#killGuard;
	#promiseTracker = null;
	#preludeExports = new Set();

	constructor(options) {
		this.#killGuard = options.killGuard;
		this.#parallelPoolWidth = options.parallelPoolWidth;
		this.#onChildEvent = typeof options.onChildEvent === "function" ? options.onChildEvent : null;
		this.#onShellWaitChange = options.onShellWaitChange;
		this.#files = createFileHelpers(options, (event) => this.#emitStatus(event));
		this.#tools = createKernelToolRegistry({
			generation: options.kernelGeneration ?? 1,
			hostToolNames: options.hostToolNames ?? [],
			foreignLanguageNames: options.foreignLanguageNames ?? [],
			disabled: options.kernelToolsDisabled === true,
		});
		this.#installGlobals();
		if (options.scopeHelper === true) installScopeHelper({ callTool: (name, args) => this.#callTool(name, args), emitStatus: (event) => this.#emitStatus(event) });
	}

	get kernelTools() {
		return this.#tools;
	}

	get shellWaitActive() {
		return this.#shellWaits.size > 0;
	}

	get preludeExports() {
		return this.#preludeExports;
	}

	async run(code, cellId, hooks) {
		this.#shellWaits.clear();
		this.#hooks = hooks;
		const promiseTracker = createCellPromiseTracker();
		this.#promiseTracker = promiseTracker;
		try {
			let prelude = "";
			let cellCode = code;
			let sourceName = cellId;
			if (code.startsWith(PREPARED_CELL_PREFIX)) {
				const prepared = JSON.parse(code.slice(PREPARED_CELL_PREFIX.length));
				if (!isPlainObject(prepared) || typeof prepared.prelude !== "string" || typeof prepared.code !== "string") throw new Error("Invalid prepared JavaScript cell payload");
				({ prelude, code: cellCode } = prepared);
				if (typeof prepared.sourceFile === "string") sourceName = prepared.sourceFile;
			}
			if (prelude) {
				const before = new Set(Object.getOwnPropertyNames(globalThis));
				indirectEval(prelude, PRELUDE_SOURCE_URL);
				for (const name of Object.getOwnPropertyNames(globalThis)) {
					if (!before.has(name)) this.#preludeExports.add(name);
				}
				for (const name of [...this.#preludeExports]) {
					if (!Object.prototype.hasOwnProperty.call(globalThis, name)) this.#preludeExports.delete(name);
				}
			}
			const shadowed = [];
			const wrapped = wrapUserCode(cellCode, shadowed);
			const source = bindKernelBun(wrapped.source);
			if (shadowed.length > 0) this.#emitText("stderr", shadowNote(shadowed));
			let pending;
			try {
				pending = indirectEval(source, sourceName);
			} catch (error) {
				// User code runs inside an async function: its exceptions reject the promise instead.
				if (error instanceof SyntaxError) error.code = "js_cell_parse_error";
				throw error;
			}
			const value = await awaitMaybePromise(pending);
			await this.#drainPendingDisplays();
			markValuePromisesNoticed(value);
			const unawaitedNotice = promiseTracker.finishCellNotice();
			if (unawaitedNotice !== undefined) this.#emitText("stderr", unawaitedNotice);
			return { value, autoDisplay: wrapped.autoDisplay };
		} finally {
			// A released run finishing late must not clear the state of the cell running now.
			if (this.#hooks === hooks) {
				this.#promiseTracker = null;
				await this.release();
			}
		}
	}

	/** Ends the current run's ownership now: its displays, its hooks, and (unless detached) its child processes. */
	async release() {
		const hooks = this.#hooks;
		this.#pendingDisplays = [];
		// A child still running here has lost its only owner: the cell that
		// spawned it is over, nothing will await it again, and it would be
		// reparented to init. Retire it the way timeout and abort cleanup
		// already do, unless the cell asked for a detached process.
		await Promise.all([this.#childrenStopping, this.#terminateChildren()]);
		this.#childrenStopping = undefined;
		if (this.#hooks === hooks) this.#hooks = null;
	}

	interrupt() {
		// The tree snapshot, SIGTERM, and SIGKILL escalation run on their own so
		// the caller's interrupt latency stays that of the acknowledgement.
		this.#childrenStopping = this.#terminateChildren();
	}

	#trackChild(child, spawnOptions) {
		if (child === null || typeof child !== "object" || typeof child.kill !== "function") return;
		// `detached: true` is the cell saying it wants the process to outlive it.
		const groupInjected = (globalThis[INJECTED_GROUP] ?? 0) > 0;
		if (isPlainObject(spawnOptions) && spawnOptions.detached === true && !groupInjected) return;
		this.#children.add(child);
		const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
		// Bun.spawn children get their group from worker-cwd.js without the injection marker, so every tracked child is
		// recorded; a child that is not a group leader names no group, and signalling it later finds nothing.
		const ownGroupLeader = !(isPlainObject(spawnOptions) && spawnOptions.detached === false);
		if (pid !== null && process.platform !== "win32" && ownGroupLeader) this.#ownedGroups.set(pid, child);
		// The host keeps its own copy of live pids: if this worker is terminated
		// while blocked, only the host can still retire them.
		if (pid !== null) this.#onChildEvent?.({ pid, state: "spawned" });
		const forget = () => {
			this.#children.delete(child);
			if (pid !== null) this.#onChildEvent?.({ pid, state: "exited" });
		};
		if (child.exited instanceof Promise) child.exited.then(forget, forget);
	}

	#terminateChildren() {
		const children = [...this.#children].filter(child => child.exitCode === null && child.signalCode === null);
		this.#children.clear();
		// A leader that already exited leaves its group id reserved only while the group has members; if that pid now
		// names a live process, it was reused by someone else and the group is not ours to signal (senpi#3020 review).
		const groups = [...this.#ownedGroups].map(([pgid, child]) => ({
			pgid,
			leaderExited: child.exitCode !== null || child.signalCode !== null,
		}));
		this.#ownedGroups.clear();
		if (children.length === 0 && groups.length === 0) return undefined;
		const roots = children.map(child => child.pid).filter(pid => Number.isInteger(pid) && pid > 0);
		const settled = Promise.allSettled(children.map(child => (child.exited instanceof Promise ? child.exited : Promise.resolve())));
		return Promise.all([
			roots.length > 0 ? terminateProcessTrees(roots, { graceMs: CHILD_TERMINATION_GRACE_MS, settled }) : undefined,
			terminateProcessGroups(groups, { graceMs: CHILD_TERMINATION_GRACE_MS }),
		]);
	}

	async #drainPendingDisplays() {
		while (this.#pendingDisplays.length > 0) {
			const pending = this.#pendingDisplays;
			this.#pendingDisplays = [];
			await Promise.all(pending);
		}
	}

	#installGlobals() {
		const logStream = (stream, values) => {
			this.#emitText(stream, `${values.map(formatValue).join(" ")}\n`);
			const notice = this.#promiseTracker?.formatLoggedNotice(values);
			if (notice !== undefined) this.#emitText("stderr", notice);
		};
		globalThis.print = (...values) => logStream("stdout", values);
		globalThis.display = value => this.#display(value);
		globalThis.log = message => this.#hooks?.emit({ type: "log", message: String(message) });
		globalThis.phase = title => this.#hooks?.emit({ type: "phase", title: String(title) });
		globalThis.env = (key, value) => this.#envHelper(key, value);
		globalThis.read = (path, options, ...rest) =>
			this.#trackAsyncHelper("read", () => this.#files.read(path, helperOptions("read", options, rest)));
		globalThis.write = (path, content) => this.#trackAsyncHelper("write", () => this.#files.write(path, content));
		globalThis.output = (...args) => this.#trackAsyncHelper("output", () => this.#output(args));
		globalThis.tool_schema = name => this.#trackAsyncHelper("tool_schema", () => this.#toolSchema(name));
		globalThis.agent = (prompt, options, ...rest) => this.#trackAsyncHelper("agent", () => this.#agent(prompt, options, rest));
		globalThis.workpool = (agent, name, options) => createWorkpool((toolName, args) => this.#callTool(toolName, args), agent, name, options);
		globalThis.parallel = thunks => this.#trackAsyncHelper("parallel", () => this.#parallel(thunks));
		globalThis.pipeline = (items, ...stages) => this.#trackAsyncHelper("pipeline", () => this.#pipeline(items, stages));
		const handles = createHandleHelpers(async (toolName, args) => await this.#callTool(toolName, args));
		globalThis.completion = (prompt, opts) =>
			this.#trackAsyncHelper("completion", async () => {
				const value = await this.#callTool("completion", { prompt, opts });
				// The host answers a {handle: true} request with a saved reference; the cell gets the control view.
				return isPlainObject(opts) && opts.handle === true ? handles.handle(value) : value;
			});
		globalThis.wait = (list, options) => this.#trackAsyncHelper("wait", () => handles.wait(list, options));
		// The `%bun add` / `%npm add` installer as a call: same environment, receipt, cancellation and codes (senpi row 38).
		globalThis.packages = Object.freeze({
			install: (manager, requirements, options = {}) =>
				this.#trackAsyncHelper("packages.install", () => {
					if (!isPlainObject(options)) throw new TypeError("packages.install(): options must be an object, e.g. { timeout: 120 }");
					return this.#callTool("__packages_install__", {
						manager,
						requirements,
						...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
					});
				}),
		});
		globalThis.handle = value => handles.handle(value);
		globalThis.tool = createToolNamespace(
			(fn, metadata) => this.#tools.define(fn, metadata),
			(name, args) => this.#trackAsyncHelper(`tool.${name}`, () => this.#callTool(name, args)),
			{ defined: () => this.#tools.defined(), undefine: (name) => this.#tools.undefine(name) },
		);
		globalThis.tools = globalThis.tool;
		globalThis.require = createCellRequire(() => globalThis.__senpi_module_context__ ?? { cwdUrl: pathToFileURL(`${process.cwd()}/`).href });
		globalThis.createRequire = createRequire;
		const originalLog = console.log.bind(console);
		const originalError = console.error.bind(console);
		const originalStdoutWrite = process.stdout.write;
		const originalStderrWrite = process.stderr.write;
		const routeWrite = (stream, originalWrite, streamName) => {
			const write = originalWrite.bind(stream);
			return (chunk, encoding, callback) => {
				if (!this.#hooks) return write(chunk, encoding, callback);
				const callbackValue = typeof encoding === "function" ? encoding : callback;
				const encodingValue = typeof encoding === "string" ? encoding : undefined;
				this.#emitText(streamName, chunkToString(chunk, encodingValue));
				if (typeof callbackValue === "function") callbackValue();
				return true;
			};
		};
		process.stdout.write = routeWrite(process.stdout, originalStdoutWrite, "stdout");
		process.stderr.write = routeWrite(process.stderr, originalStderrWrite, "stderr");
		console.log = (...values) => logStream("stdout", values);
		console.error = (...values) => logStream("stderr", values);
		const restoreShellCapture = installShellCapture({
			isActive: () => this.#hooks !== null,
			emitText: (stream, data) => this.#emitText(stream, data),
			onChild: (child, spawnOptions) => this.#trackChild(child, spawnOptions),
			...(this.#killGuard === undefined ? {} : { killGuard: this.#killGuard }),
			onShellWait: (promise, waiting) => {
				if (waiting) this.#shellWaits.add(promise);
				else this.#shellWaits.delete(promise);
				this.#onShellWaitChange?.();
			},
		});
		globalThis.__senpi_restore_console__ = () => {
			console.log = originalLog;
			console.error = originalError;
			process.stdout.write = originalStdoutWrite;
			process.stderr.write = originalStderrWrite;
			restoreShellCapture();
		};
	}

	#emitText(stream, data) {
		this.#hooks?.emit({ type: "text", stream, data });
	}

	#emitStatus(event) {
		this.#hooks?.emit({ type: "status", event });
	}

	#trackAsyncHelper(helperName, run) {
		if (this.#promiseTracker !== null) return this.#promiseTracker.track(helperName, run);
		try {
			return Promise.resolve(run());
		} catch (error) {
			return Promise.reject(error);
		}
	}

	#display(value) {
		if (isPromiseLike(value)) {
			const notice = this.#promiseTracker
				? this.#promiseTracker.formatDisplayNotice(value)
				: "[eval] display() received an un-awaited Promise; use `display(await ...)` instead.\n";
			this.#emitText("stderr", notice);
			return;
		}
		if (value && typeof value === "object") {
			if (value.type === "markdown" && typeof value.text === "string") {
				this.#hooks?.emit({ type: "display", mimeType: "text/markdown", dataBase64: encodeBase64(value.text) });
				return;
			}
			const ops = resolveDisplayOps(value);
			if (ops !== undefined) return this.#applyDisplayOps(ops);
			try {
				const seenPromises = [];
				const serialized = JSON.stringify(redactImageValue(value), (_key, entry) => {
					if (!isPromiseLike(entry)) return entry;
					seenPromises.push(entry);
					return promisePlaceholder(entry);
				});
				for (const entry of seenPromises) markPromiseNoticed(entry);
				this.#hooks?.emit({ type: "display", mimeType: "application/json", dataBase64: encodeBase64(serialized) });
				if (seenPromises.length > 0) {
					const notice = this.#promiseTracker?.formatLoggedNotice(seenPromises);
					if (notice !== undefined) this.#emitText("stderr", notice);
				}
			} catch (error) {
				if (!(error instanceof TypeError)) throw error;
				this.#emitText("stdout", `${inspect(redactImageValue(value), { colors: false, depth: 5 })}\n`);
				const notice = this.#promiseTracker?.formatLoggedNotice([value]);
				if (notice !== undefined) this.#emitText("stderr", notice);
			}
			return;
		}
		this.#emitText("stdout", `${String(value)}\n`);
	}

	#applyDisplayOps(ops) {
		let pending;
		for (const op of ops) {
			if (op.kind === "frame") this.#hooks?.emit({ type: "display", mimeType: op.mimeType, dataBase64: op.dataBase64 });
			else if (op.kind === "text") this.#emitText("stdout", `${op.text}\n`);
			else {
				pending = encodeDisplayImage(op.value).then((encoded) => this.#applyDisplayOps(encoded));
				this.#pendingDisplays.push(pending);
			}
		}
		return pending;
	}

	#envHelper(key, value) {
		if (key === undefined || key === null || key === "") {
			const merged = Object.fromEntries(Object.entries({ ...process.env, ...Object.fromEntries(this.#env) }).sort());
			this.#emitStatus({ op: "env", count: Object.keys(merged).length, keys: Object.keys(merged).slice(0, 20) });
			return merged;
		}
		const name = String(key);
		if (value !== undefined) {
			const stringValue = String(value);
			this.#env.set(name, stringValue);
			this.#emitStatus({ op: "env", key: name, value: stringValue, action: "set" });
			return stringValue;
		}
		const result = this.#env.get(name) ?? process.env[name];
		this.#emitStatus({ op: "env", key: name, value: result, action: "get" });
		return result;
	}

	async #output(args) {
		let ids = args;
		let options = {};
		const last = args.at(-1);
		if (isPlainObject(last)) {
			ids = args.slice(0, -1);
			options = last;
		}
		return await this.#callTool(reservedTool("__senpi_reserved_output_tool__", "output"), {
			ids: ids.map(String),
			...options,
		});
	}

	async #agent(prompt, options, rest) {
		if (inKernelToolInvoke()) throw kernelToolError("kernel_tool_recursion", "kernel tools may not invoke agent()");
		const parsed = optionsArg({
			name: "agent",
			value: options,
			rest,
			keys: ["agent", "model", "label", "schema", "isolated", "apply", "merge"],
			example: "{ agent, model, label, schema, isolated, apply, merge, handle }",
		});
		const { handle, ...callArgs } = parsed;
		const response = await this.#callTool(reservedTool("__senpi_reserved_agent_tool__", "agent"), {
			prompt: String(prompt),
			...callArgs,
			handle: Boolean(handle),
		});
		const responseRecord = isPlainObject(response) ? response : {};
		const text = Object.hasOwn(responseRecord, "text") ? responseRecord.text : response;
		const output = Object.hasOwn(callArgs, "schema")
			? Object.hasOwn(responseRecord, "data")
				? responseRecord.data
				: JSON.parse(String(text))
			: text;
		if (!handle) return output;
		const details = Object.hasOwn(responseRecord, "id")
			? responseRecord
			: isPlainObject(responseRecord.details) ? responseRecord.details : responseRecord;
		const id = details.id;
		if (id === undefined || id === null) return { text, output: text, handle: null, id: null, agent: null };
		const node = {
			text,
			output: text,
			handle: details.handle ?? `agent://${id}`,
			id,
			run_epoch: details.run_epoch,
			agent: details.agent ?? callArgs.agent ?? null,
		};
		if (Object.hasOwn(callArgs, "schema")) node.data = output;
		if (isPlainObject(responseRecord.details) && Object.hasOwn(responseRecord.details, "isolation")) {
			node.details = { isolation: responseRecord.details.isolation };
		}
		for (const key of ["isolated", "patchPath", "branchName", "nestedPatches", "changesApplied", "isolationSummary"]) {
			if (details[key] !== undefined) node[key] = details[key];
		}
		return node;
	}

	async #toolSchema(name) {
		const args = name === undefined || name === null ? {} : { name: String(name) };
		return await this.#callTool(reservedTool("__senpi_reserved_schema_tool__", "tool_schema"), args);
	}

	async #callTool(toolName, args) {
		const hooks = this.#hooks;
		if (!hooks) throw new Error("tool call outside active JS cell");
		if (
			typeof globalThis.__senpi_timeout_pause_op__ !== "string" ||
			typeof globalThis.__senpi_timeout_resume_op__ !== "string"
		) {
			throw new Error("timeout bridge is unavailable");
		}
		this.#emitStatus({ op: globalThis.__senpi_timeout_pause_op__ });
		try {
			return await hooks.callTool(toolName, args);
		} finally {
			this.#emitStatus({ op: globalThis.__senpi_timeout_resume_op__ });
		}
	}

	async #parallel(thunks) {
		const width = Number.isFinite(this.#parallelPoolWidth) ? Math.trunc(this.#parallelPoolWidth) : 1;
		return await settleParallel(thunks, width);
	}

	async #pipeline(items, stages) {
		let current = Array.from(items ?? []);
		for (const stage of stages) {
			if (typeof stage !== "function") throw new TypeError("pipeline() stages must be functions");
			current = await this.#parallel(current.map(item => async () => await stage(item)));
		}
		return current;
	}
}

function shadowNote(names) {
	const list = names.map((name) => `\`${name}\``).join(", ");
	const restore = names.map((name) => `delete ${name}`).join("; ");
	return `Note: ${list} ${names.length === 1 ? "shadows a kernel or platform global" : "shadow kernel or platform globals"} in your later cells; the kernel and imported libraries keep the original. \`${restore}\` restores ${names.length === 1 ? "it" : "them"}.\n`;
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionsArg(options) {
	const { name, value, rest, keys, example } = options;
	if (isPlainObject(value)) {
		if (rest.some(item => item !== undefined && item !== null)) throw new TypeError(`${name}() options cannot mix object and positional forms`);
		return value;
	}
	const values = [value, ...rest];
	for (let index = keys.length; index < values.length; index += 1) {
		if (values[index] !== undefined && values[index] !== null) throw new TypeError(`${name}() accepts ${example}`);
	}
	return Object.fromEntries(keys.flatMap((key, index) => values[index] === undefined || values[index] === null ? [] : [[key, values[index]]]));
}

function helperOptions(name, value, rest) {
	return optionsArg({ name, value, rest, keys: ["offset", "limit"], example: "{ offset, limit }" });
}

function reservedTool(globalName, helperName) {
	const value = globalThis[globalName];
	if (typeof value !== "string") throw new Error(`${helperName}() bridge is unavailable`);
	return value;
}

function chunkToString(chunk, encoding) {
	if (typeof chunk === "string") return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString(encoding ?? "utf8");
	return String(chunk);
}

function encodeBase64(value) {
	return Buffer.from(value, "utf8").toString("base64");
}

function formatValue(value) {
	const sanitized = redactImageValue(value);
	return typeof sanitized === "string" ? sanitized : inspect(sanitized, { colors: false, depth: 5 });
}
