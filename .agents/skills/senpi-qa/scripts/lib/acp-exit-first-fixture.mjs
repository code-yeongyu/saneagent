import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Test-only extension: it delays delivery of actual pipe events, not child exit or the peer's writes. */
export function acpTimingExtension({ root, peer, trace, releaseAt, configAckAt, promptAt, inherited, tickCutoff }) {
	const acp = "packages/coding-agent/src/core/extensions/builtin/acp/settlement-clock.ts";
	const protocol = "packages/coding-agent/src/core/extensions/builtin/acp/protocol.ts";
	const stream = "packages/coding-agent/src/core/extensions/builtin/mistral-sub/stream.ts";
	const url = (file) => JSON.stringify(pathToFileURL(join(root, file)).href);
	return `
		import { ChildProcess } from "node:child_process";
		import { appendFileSync, readFileSync } from "node:fs";

		export default (pi) => pi.on("session_start", async () => {
			const load = new Function("url", "return import(url)");
			const { acpClock } = await load(${url(acp)});
			const { DEFAULT_MISTRAL_SUB_BUDGET } = await load(${url(stream)});
			let now = 0;
			const record = (event, fields = {}) =>
				appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ event, now, ...fields }) + "\\n");
			Object.assign(DEFAULT_MISTRAL_SUB_BUDGET, { attemptDeadlineMs: 100, turnBudgetMs: 115, minAttemptMs: 20 });
			acpClock.now = () => now;
			// Ingress must consult the clock even when no timer callback is delivered.
			const wakes = new Map();
			acpClock.wake = (callback, delay) => {
				if (!${Boolean(tickCutoff)}) return () => {};
				wakes.set(callback, now + delay);
				return () => wakes.delete(callback);
			};
			${configAckAt === undefined ? "" : `
				const { AcpClient } = await load(${url(protocol)});
				const config = AcpClient.prototype.setConfigOption;
				AcpClient.prototype.setConfigOption = async function (id, option, ...args) {
					await config.call(this, id, option, ...args);
					if (option === "max_turns") record("last-config-accepted");
				};
				${promptAt === undefined ? "" : `
					const prompt = AcpClient.prototype.prompt;
					AcpClient.prototype.prompt = async function (...args) {
						now = ${promptAt};
						record("prompt-attempt");
						return prompt.call(this, ...args);
					};
				`}
			`}

			const emitChild = ChildProcess.prototype.emit;
			ChildProcess.prototype.emit = function (event, ...args) {
				if (event === "spawn" && this.spawnfile === ${JSON.stringify(peer)}) {
					const { stdout, stdin, pid } = this;
					if (!stdout || !stdin) throw new Error("fixture child has no real stdio");
					let held = false;
					let released = false;
					let waitingForConfig = false;
					const queued = [];
					const write = stdin.write;
					stdin.write = function (data, ...rest) {
						const { method, params } = JSON.parse(data);
						if (released) record("post-exit-write", { pid, method });
						if (${configAckAt !== undefined} && method === "session/set_config_option" && params?.configId === "max_turns") {
							waitingForConfig = true;
							record("last-config-write", { pid });
						}
						if (method === "session/prompt") {
							held = ${releaseAt !== undefined};
							record("prompt-write", { pid });
						}
						return write.call(this, data, ...rest);
					};
					const emitStdout = stdout.emit;
					const consume = (kind, values) => {
						record(kind === "data" ? "tail-data" : "tail-eof", {
							pid, ...(kind === "data" ? { bytes: values[0].length } : {}),
						});
						return emitStdout.call(stdout, kind, ...values);
					};
					stdout.emit = function (kind, ...values) {
						if (kind !== "data" && kind !== "end") return emitStdout.call(this, kind, ...values);
						if (kind === "data" && waitingForConfig) {
							waitingForConfig = false;
							now = ${configAckAt ?? 0};
							record("last-config-consume", { pid, bytes: values[0].length });
						}
						if (held) {
							queued.push([kind, values]);
							return true;
						}
						return released ? consume(kind, values) : emitStdout.call(this, kind, ...values);
					};
					// The lane installed its real exit observer before spawning any work RPC.
					if (${releaseAt !== undefined}) this.prependOnceListener("exit", () => { now = 40; });
					this.once("exit", (code, signal) => {
						record("exit-observed", { pid, code, signal });
						${releaseAt === undefined ? "" : `
								now = ${tickCutoff ? 50 : releaseAt};
							released = true;
							held = false;
								${inherited ? `
									const holder = Number(readFileSync(${JSON.stringify(inherited)}, "utf8"));
									process.kill(holder, 0);
									record("inherited-writer-live", { pid, holder });
								` : ""}
							for (const [kind, values] of queued) consume(kind, values);
								${tickCutoff ? `
									setImmediate(() => {
										now = ${releaseAt};
										process.kill(holder, 0);
										record("original-cutoff", { pid, holder, scheduled: [...wakes.values()] });
										for (const [wake, at] of [...wakes]) {
											if (at > now || !wakes.delete(wake)) continue;
											wake();
										}
									});
								` : ""}
						`}
					});
				}
				return emitChild.call(this, event, ...args);
			};
		});
	`;
}
