import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const HOST_EMIT = fileURLToPath(new URL("../../../src/cli/host-emit.ts", import.meta.url));

// omo#14896: `omo host session list --json | cat` arrived cut at exactly 65,536 bytes. Once a process touches
// process.stdout, libuv leaves a pipe on fd 1 non-blocking, so one writeSync stops at whatever the pipe buffer holds
// (64 KiB on Linux) and the rest of the line was dropped.
function emitThroughPipe(
	bytes: number,
): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }> {
	const script = `process.stdout; const { emit } = await import(${JSON.stringify(HOST_EMIT)}); emit({ rows: "x".repeat(${bytes}) });`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") }),
		);
	});
}

describe("host emit through a pipe", () => {
	test("#given a non-blocking stdout pipe #when a line larger than the pipe buffer is emitted #then the reader gets the whole line", async () => {
		const result = await emitThroughPipe(300_000);
		expect(result.err).toBe("");
		expect(result.code).toBe(0);
		expect(result.out.endsWith("\n")).toBe(true);
		expect(JSON.parse(result.out)).toEqual({ rows: "x".repeat(300_000) });
	});
});
