// Windows module-job bodies for the tool-job tests (senpi#3566 todo 4, senpi#4230). Each recorded command is one process
// with no children: the job lets a member's children leave silently, so a child would outlive the test's teardown.
import { execFileSync, spawn } from "node:child_process";

/** Starts a long command that writes `marker` and returns its pid at once, leaving it running inside the job. */
export function startGated(input: { readonly params: { readonly marker: string } }) {
	const script = `require("node:fs").writeFileSync(${JSON.stringify(input.params.marker)}, ""); setInterval(() => {}, 1000);`;
	const command = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
	return { content: [{ type: "text", text: String(command.pid) }], details: { pid: command.pid } };
}

/**
 * senpi#8555 review: a synchronous command that writes its pid to `pidFile` and never ends, so the job never returns -
 * the generation is torn down while the command still runs.
 */
export function holdSync(input: { readonly params: { readonly pidFile: string } }) {
	const script = `require("node:fs").writeFileSync(${JSON.stringify(input.params.pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
	execFileSync(process.execPath, ["-e", script], { stdio: "ignore" });
	return { content: [{ type: "text", text: "returned" }], details: {} };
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
