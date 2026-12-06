/** Fixture source for the Node CLI. It holds real I/O on the selected unbound session file only. */
export function durableStagingExtension({ reached, release, preflightLog, refuse }) {
	const at = JSON.stringify(reached);
	const gate = JSON.stringify(release);
	const preflight = JSON.stringify(preflightLog);
	return `
		import fs, { appendFileSync, existsSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
		import fsp from "node:fs/promises";
		import { syncBuiltinESMExports } from "node:module";
		import { dirname } from "node:path";
		import { isDeepStrictEqual } from "node:util";

		function signal(path, data) {
			writeFileSync(path + ".tmp", JSON.stringify(data));
			renameSync(path + ".tmp", path);
		}
		function releaseHeader() {
			return new Promise((resolve) => {
				const watcher = watch(dirname(${gate}), check);
				function check() {
					if (!existsSync(${gate})) return;
					watcher.close();
					resolve();
				}
				check();
			});
		}

		export default (pi) => {
			pi.on("session_start", async (_event, ctx) => {
				const manager = ctx.sessionManager;
				const file = manager.getSessionFile();
				if (!file || manager.durable !== undefined || manager.bindPending)
					throw new Error("fixture requires the unbound file authority");
				const headerWritten = Promise.withResolvers();
				const realOpen = fsp.open;
				const realOpenSync = fs.openSync;
				const release = releaseHeader();
				fs.openSync = function (path, flags, ...args) {
					if (path === file && flags === "wx") {
						const stack = new Error().stack?.split("\\n").slice(2, 9).map((line) => line.trim());
						appendFileSync(${at} + ".unexpected-open", JSON.stringify(stack) + "\\n");
					}
					return realOpenSync.call(this, path, flags, ...args);
				};
				fsp.open = async function (path, flags, ...rest) {
					const handle = await realOpen.call(this, path, flags, ...rest);
					if (path !== file || flags !== "wx") return handle;
					const write = handle.writeFile;
					let first = true;
					handle.writeFile = async function (data, ...options) {
						if (first) {
							first = false;
							await write.call(this, data, ...options);
							headerWritten.resolve();
							await release;
							return;
						}
						if (${refuse} && data.includes('"role":"assistant"')) {
							signal(${at} + ".writer", { refused: true });
							throw new Error("fixture refused authoritative deferred assistant write");
						}
						return write.call(this, data, ...options);
					};
					return handle;
				};
				syncBuiltinESMExports();
				const writing = manager.persistHeaderNow();
				writing.then(
					() => signal(${at} + ".writer", { refused: false }),
					(error) => signal(${at} + ".writer-failure", { message: error.message }),
				);

				let stage;
				const appendOwned = manager.appendOwnedMessage;
				manager.appendOwnedMessage = function (message, ...options) {
					const id = appendOwned.call(this, message, ...options);
					if (stage || message.role !== "assistant" || message.provider !== "mistral-sub") return id;
					const position = this.getMessageEntryPosition(message);
					stage = { id, order: position?.order, stop: message.stopReason };
					void this.getEntry(id).then((entry) => {
						signal(${at}, {
							...stage, file, parentId: entry?.parentId, sessionId: this.getSessionId(),
							liveLeaf: this.getLeafId(), liveMatch: position?.entryId === id && isDeepStrictEqual(entry?.message, message),
						});
					});
					return id;
				};
				const appendSettlement = manager.appendSettlementMessage;
				manager.appendSettlementMessage = async function (message) {
					const receipt = await appendSettlement.call(this, message);
					if (stage?.id === receipt.entryId) {
						const disk = readFileSync(file, "utf8");
						const records = disk.trimEnd().split("\\n").map((line) => JSON.parse(line));
						const row = records.find((entry) => entry.id === receipt.entryId);
						const persisted = row?.message;
						// JSONL adds the file-local tool/result correlation key to a committed tool call.
						const content = persisted?.content.map((block) => {
							if (block.type !== "toolCall") return block;
							const { runtimeItemKey, ...disposition } = block;
							return typeof runtimeItemKey === "string" ? disposition : block;
						});
						signal(${at} + ".ack", {
							kind: receipt.kind, id: receipt.entryId, parentId: receipt.parentId, order: receipt.order,
							writerCompleted: existsSync(${at} + ".writer"),
							fileMatch: disk.endsWith("\\n") && row?.parentId === receipt.parentId
								&& isDeepStrictEqual({ ...persisted, content }, receipt.message),
						});
					}
					return receipt;
				};
				await headerWritten.promise;
			});
			pi.on("tool_call", ({toolCallId, input}) =>
				appendFileSync(${preflight}, JSON.stringify({ toolCallId, path: input.path,
					ackExisted: existsSync(${at} + ".ack") }) + "\\n")
			);
		};
	`;
}
