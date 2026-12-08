#!/usr/bin/env node
/**
 * senpi#6470 — a host dialog that another dialog replaces must still close its `herdr:blocked` pair.
 *
 * Drives the real TUI from source in tmux (sandboxed). A sandbox extension opens dialog A, replaces it with
 * dialog B, and records every `herdr:blocked` event to a JSONL file. The script answers B with Enter and then
 * asserts that every opened block was closed: before the fix, A's block stayed open forever and the pane kept
 * reporting `blocked` with no dialog on screen.
 *
 * Usage:
 *   node .agents/skills/senpi-qa/scripts/scenarios/dialog-dismiss-herdr-block-qa.mjs [--evidence SLUG]
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	cliEntry,
	createChecks,
	evidenceDir,
	guardRealAuth,
	installCleanupHooks,
	makeSandbox,
	readJsonl,
	repoRoot,
	stripAnsi,
	tsxEntry,
} from "../lib/common.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shq = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const argv = process.argv.slice(2);
const evidenceIndex = argv.indexOf("--evidence");
const evidenceSlug = evidenceIndex >= 0 ? argv[evidenceIndex + 1] : undefined;

const EXTENSION = `import { appendFileSync } from "node:fs";
export default function (pi) {
	const log = process.env.QA_BLOCKED_LOG;
	pi.events.on("herdr:blocked", (data) => appendFileSync(log, JSON.stringify(data) + "\\n"));
	pi.registerCommand("qa-replace-dialog", {
		description: "open dialog A, then replace it with dialog B",
		handler: async (_args, ctx) => {
			const first = ctx.ui.select("QA dialog A", ["a1", "a2"]);
			void first.then((value) => appendFileSync(log, JSON.stringify({ settled: "A", value: value ?? null }) + "\\n"));
			const second = await ctx.ui.select("QA dialog B", ["b1", "b2"]);
			appendFileSync(log, JSON.stringify({ settled: "B", value: second ?? null }) + "\\n");
			ctx.ui.notify("qa dialogs settled", "info");
		},
	});
}
`;

async function waitFor(read, predicate, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	let last = "";
	while (Date.now() < deadline) {
		last = read();
		if (predicate(last)) return last;
		await sleep(250);
	}
	throw new Error(`timed out; last screen:\n${stripAnsi(last).split("\n").slice(-12).join("\n")}`);
}

async function main() {
	installCleanupHooks();
	const guard = guardRealAuth();
	const checks = createChecks("dialog-dismiss-herdr-block-qa");
	const root = repoRoot();
	const box = makeSandbox("dialog-dismiss");
	const extensionPath = join(box.cwd, "qa-replace-dialog.mjs");
	const logPath = join(box.cwd, "blocked.jsonl");
	writeFileSync(extensionPath, EXTENSION);
	writeFileSync(logPath, "");

	const session = `senpi-qa-6470-${process.pid}`;
	const tmux = (...args) => execFileSync("tmux", args, { encoding: "utf8" });
	const capture = () => {
		try {
			return tmux("capture-pane", "-t", session, "-p", "-S", "-");
		} catch {
			return "";
		}
	};
	const shell = [
		`cd ${shq(box.cwd)}`,
		`export SENPI_CODING_AGENT_DIR=${shq(box.agentDir)} SENPI_CODING_AGENT_SESSION_DIR=${shq(box.sessionDir)} HOME=${shq(box.env.HOME)} USERPROFILE=${shq(box.env.USERPROFILE)} PI_OFFLINE=1 PI_TELEMETRY=0 SENPI_OMO_LOCAL_UPDATE=0 QA_BLOCKED_LOG=${shq(logPath)}`,
		`exec ${shq(process.execPath)} ${shq(tsxEntry(root))} --tsconfig ${shq(join(root, "tsconfig.json"))} ${shq(cliEntry(root))} --no-context-files --no-skills --approve --no-session -e ${shq(extensionPath)}`,
	].join("; ");

	let screens = {};
	try {
		tmux("new-session", "-d", "-s", session, "-x", "120", "-y", "34", shell);
		screens.boot = await waitFor(capture, (text) => stripAnsi(text).includes("❯"));
		tmux("send-keys", "-t", session, "-l", "/qa-replace-dialog");
		tmux("send-keys", "-t", session, "Enter");
		screens.dialogB = await waitFor(capture, (text) => stripAnsi(text).includes("QA dialog B"));
		tmux("send-keys", "-t", session, "Enter");
		screens.settled = await waitFor(capture, (text) => stripAnsi(text).includes("qa dialogs settled"));
	} catch (error) {
		checks.ok("scripted dialog run", false, error instanceof Error ? error.message : String(error));
	} finally {
		try {
			tmux("kill-session", "-t", session);
		} catch {}
	}

	const events = existsSync(logPath) ? readJsonl(readFileSync(logPath, "utf8")) : [];
	const blocks = events.filter((event) => typeof event.active === "boolean");
	const openIds = new Set();
	for (const event of blocks) {
		if (event.active) openIds.add(event.id);
		else openIds.delete(event.id);
	}
	const opened = blocks.filter((event) => event.active);
	const settledA = events.find((event) => event.settled === "A");
	const settledB = events.find((event) => event.settled === "B");

	checks.ok("both dialogs opened a herdr block", opened.length === 2, `${opened.length} opened`);
	checks.ok("replaced dialog A settled as dismissed", settledA !== undefined && settledA.value === null, JSON.stringify(settledA));
	checks.ok("dialog B kept its answer", settledB?.value === "b1", JSON.stringify(settledB));
	checks.ok("no herdr block left open", openIds.size === 0, openIds.size === 0 ? "" : `open: ${[...openIds].join(", ")}`);
	checks.ok("real auth unchanged", guard.assertUnchanged(), guard.path);

	if (evidenceSlug) {
		const dir = evidenceDir(evidenceSlug);
		writeFileSync(join(dir, "herdr-blocked-events.jsonl"), readFileSync(logPath, "utf8"));
		for (const [name, raw] of Object.entries(screens)) writeFileSync(join(dir, `screen-${name}.txt`), stripAnsi(raw));
		process.stdout.write(`evidence: ${dir}\n`);
	}
	process.exitCode = checks.finish() ? 0 : 1;
}

await main();
