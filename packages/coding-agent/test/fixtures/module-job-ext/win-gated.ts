// Windows module-job body for the kill-before-heartbeat test (senpi#3566 todo 4): starts a long command that waits on a
// named event and returns its pid at once, leaving the command running inside the tool child's job.
import { spawn } from "node:child_process";

export function startGated(input: { readonly params: { readonly marker: string; readonly gate: string } }) {
	// cmd.exe parses its own command line, not the C runtime's quoting Node applies to an argument array: the line goes
	// verbatim, wrapped for /s.
	const command = spawn(
		"cmd.exe",
		["/d", "/s", "/c", `"echo.> "${input.params.marker}" && waitfor ${input.params.gate} /t 300"`],
		{ stdio: "ignore", windowsVerbatimArguments: true },
	);
	return { content: [{ type: "text", text: String(command.pid) }], details: { pid: command.pid } };
}

/**
 * senpi#4230: a CLI that starts its own daemon. The recorded command waits for `<dir>/go` (so it is already a job member),
 * then starts a long-lived child with a plain `detached` spawn - no `CREATE_BREAKAWAY_FROM_JOB` - and writes its pid to
 * `<dir>/daemon.pid`.
 */
export function startDaemonizing(input: { readonly params: { readonly dir: string } }) {
	const script = `
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.SENPI_4230_DIR;
let started = false;
const start = () => {
	if (started || !fs.existsSync(path.join(dir, "go"))) return;
	started = true;
	const daemon = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
	daemon.unref();
	fs.writeFileSync(path.join(dir, "daemon.pid"), String(daemon.pid));
};
fs.watch(dir, start);
start();
setInterval(() => {}, 1000);
`;
	const command = spawn(process.execPath, ["-e", script], {
		stdio: "ignore",
		env: { ...process.env, SENPI_4230_DIR: input.params.dir },
	});
	return { content: [{ type: "text", text: String(command.pid) }], details: { pid: command.pid } };
}

export function sleepFor(input: { readonly params: { readonly ms: number } }) {
	return new Promise((resolveSleep) =>
		setTimeout(
			() => resolveSleep({ content: [{ type: "text", text: "slept" }], details: { pid: process.pid } }),
			input.params.ms,
		),
	);
}
