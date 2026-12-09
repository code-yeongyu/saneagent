import { judgeCommand } from "../../../kill-guard/command.ts";
import { hostKillGuardContext, killGuardProtectedPids, readKillGuardSetting } from "../../../kill-guard/host.ts";
import { activateKillGuardRuntime, releaseKillGuardRuntime } from "../../../kill-guard/runtime.ts";
import { refuse } from "../../../kill-guard/verdict.ts";
import type { ExtensionAPI, ToolCallEventResult } from "../../types.ts";

const SUBMIT_KEYS = new Set(["enter", "return"]);
const BACKSPACE = new Set(["\b", "\x7f"]);
const isLineBreak = (char: string) => char === "\r" || char === "\n";
const isControl = (char: string) => {
	const code = char.codePointAt(0) ?? 0;
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};
const isNonAscii = (char: string) => (char.codePointAt(0) ?? 0) >= 0x80;

/** A locale name whose codeset is UTF-8: `UTF-8`, `C.UTF-8`, `en_US.utf8`, `de_DE.UTF-8@euro`. */
const UTF8_LOCALE = /(?:^|\.)utf-?8(?:@|$)/i;

/**
 * The terminal's locale when it is not UTF-8: the first of `LC_ALL`, `LC_CTYPE` and `LANG` that is set (`""` for none,
 * the C locale), or `undefined` for a UTF-8 locale. `env` is the environment the PTY shell starts with: senpi's own,
 * overlaid by the session's caller env (`ctx.sessionEnv`), as the terminal's bash tool builds it.
 */
function nonUtf8Locale(env: Readonly<Record<string, string | undefined>>): string | undefined {
	const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
	return UTF8_LOCALE.test(locale) ? undefined : locale;
}

/**
 * Refuses a `bash_input` call whose text holds a character >= U+0080 under a locale that is not UTF-8 (senpi#5373).
 * Every byte of such a character is >= 0x80, and a line editor there may read each one as a meta key (readline's
 * `convert-meta`: `KILL -9 -1` followed by M-b M-b M-l runs `kill -9 -1`) or insert it literally, depending on its
 * version and configuration. The line the shell runs cannot be known before it is written, so the guard fails closed
 * instead of judging the text as typed. `keys` is checked too: a single-character key is written verbatim, and every
 * named key is ASCII, so a non-ASCII key is always such a character.
 */
function metaByteRefusal(
	input: Record<string, unknown>,
	sessionEnv: Readonly<Record<string, string>> | undefined,
): ToolCallEventResult | undefined {
	const text = typeof input.input === "string" ? input.input : "";
	const keys = Array.isArray(input.keys) ? input.keys.filter((key) => typeof key === "string") : [];
	if (![text, ...keys].some((part) => [...part].some(isNonAscii))) return undefined;
	const locale = nonUtf8Locale(sessionEnv === undefined ? process.env : { ...process.env, ...sessionEnv });
	if (locale === undefined) return undefined;
	const verdict = refuse(
		"R5",
		`bash_input text or keys hold a non-ASCII character and the terminal's locale (${locale || "unset"}) is not UTF-8, so the line editor may read its bytes as meta keys and the line it runs is not known`,
		"Type the text as ASCII (bash's $'\\xNN' writes any byte), run the command with the bash tool, or start senpi under a UTF-8 locale.",
	);
	return { block: true, reason: verdict.message };
}

/** The command text of a `bash` or `monitor` call, or `undefined` for any other tool. */
function commandOf(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName !== "bash" && toolName !== "monitor") return undefined;
	return typeof input.command === "string" ? input.command : undefined;
}

/**
 * The lines a `bash_input` call submits when it is plain typing: printable text and backspace, Enter from `submit`, a
 * line break in the text or an `enter` key, and no other named key. `undefined` for any other call (escape sequences,
 * control keys, history or cursor keys): those reach whatever program owns the terminal, which the guard cannot see,
 * so they run unjudged here and the shell that runs them judges the command (PATH shims, the shell's `kill`).
 * Text an earlier call typed without a line break is not tracked.
 */
function plainSubmittedLines(input: Record<string, unknown>): string[] | undefined {
	const keys = Array.isArray(input.keys) ? input.keys : [];
	if (!keys.every((key) => typeof key === "string" && SUBMIT_KEYS.has(key.trim().toLowerCase()))) return undefined;
	const text = typeof input.input === "string" ? input.input : "";
	const submit = typeof input.submit === "boolean" ? input.submit : text.length > 0;
	const lines: string[] = [];
	let line: string[] = [];
	for (const char of `${text}${submit ? "\r" : ""}${"\r".repeat(keys.length)}`) {
		if (isLineBreak(char)) {
			lines.push(line.join(""));
			line = [];
		} else if (BACKSPACE.has(char)) line.pop();
		else if (isControl(char)) return undefined;
		else line.push(char);
	}
	return lines;
}

/**
 * Refuses an agent shell command that would signal every process, a protected process (pid 1, the agent, its
 * ancestors, the user's service manager) or a process group holding one (senpi#5349,
 * code-yeongyu/oh-my-openagent#12096). One `tool_call` handler covers the PTY and core `bash`, `monitor`,
 * `bash_input` and nested `tool.bash` calls, independent of the permission preset. At session start it also activates
 * the runtime layer (PATH shims, bash's BASH_ENV wrapper and its PROMPT_COMMAND hook for interactive bash) that judges
 * the real argv of every agent-spawned `kill`, `pkill` and `killall`. `terminal.killGuard: "off"` in user settings
 * turns both off.
 */
export default function killGuardExtension(pi: ExtensionAPI): void {
	let enabled = true;
	const holder = {};
	const refusal = (command: string): ToolCallEventResult | undefined => {
		// The PTY bash tool, the core bash tool and monitors start the command in a fresh session and process group.
		const verdict = judgeCommand(command, hostKillGuardContext({ kind: "fresh-session" }, "bash"));
		return verdict.action === "refuse" ? { block: true, reason: verdict.message } : undefined;
	};
	pi.on("session_start", (_event, ctx) => {
		enabled = readKillGuardSetting(ctx.cwd, ctx.agentDir) === "on";
		if (!enabled) {
			// Only this session's hold: another session in the process keeps its own until it reads the setting.
			releaseKillGuardRuntime(holder);
			ctx.ui.notify(
				'kill guard off: agent commands may signal any process ("terminal.killGuard": "off")',
				"warning",
			);
			return;
		}
		try {
			activateKillGuardRuntime({
				holder,
				agentDir: ctx.agentDir,
				protectedPids: killGuardProtectedPids,
				warn: (message) => ctx.ui.notify(message, "warning"),
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(
				`[senpi:kill-guard] the runtime shims could not be installed (${detail}); signals whose targets are only known when a command runs are not judged`,
				"warning",
			);
		}
	});
	pi.on("session_shutdown", () => {
		releaseKillGuardRuntime(holder);
	});
	pi.on("tool_call", (event, ctx): ToolCallEventResult | undefined => {
		if (!enabled) return undefined;
		if (event.toolName === "bash_input") {
			// Each submitted line runs, each line break a command separator; a refused call writes nothing.
			const metaBytes = metaByteRefusal(event.input, ctx.sessionEnv);
			if (metaBytes !== undefined) return metaBytes;
			const lines = plainSubmittedLines(event.input);
			return lines === undefined || lines.length === 0 ? undefined : refusal(lines.join("\n"));
		}
		const command = commandOf(event.toolName, event.input);
		return command === undefined ? undefined : refusal(command);
	});
}
