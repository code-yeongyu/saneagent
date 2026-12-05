import { getAgentDir } from "../../config.ts";
import type { ShellConfig } from "../../utils/shell.ts";
import { createSessionLogger } from "../session-log.ts";

const REDIRECT_TARGET_END = /[\s;|&)<>]/;
const COMMENT_START_AFTER = /[\s;&|()]/;
/**
 * Shell syntax the scanner does not track: ANSI-C strings, `[[ ]]` tests, arithmetic (`(( ))`, `$[ ]`),
 * parameter expansions and here-documents. Each can hold a `>` that is no redirect, or quotes the scanner would misread, so a
 * command containing one runs as written.
 */
const UNTRACKED_SYNTAX = ["$'", "[[", "((", "$[", "${", "<<"];

/**
 * Rewrites output redirects whose target is the cmd.exe device name `nul` (`>nul`, `2>nul`, `&>nul`,
 * `>>NUL`, `>|nul`) to `/dev/null`. Git Bash creates a literal `nul` file for them, which git cannot index
 * (senpi#3765). Only an unquoted redirect target that is exactly `nul` (any case) changes; quoted text,
 * comments, words such as `nullable` or `nul.txt`, and input redirects stay as written. A command with
 * syntax the scanner does not track (`UNTRACKED_SYNTAX`, or a command substitution inside double quotes)
 * is returned unchanged.
 */
export function mapWindowsNulRedirects(command: string): string {
	if (UNTRACKED_SYNTAX.some((syntax) => command.includes(syntax))) return command;
	let out = "";
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== undefined) {
			if (quote === '"' && (ch === "`" || (ch === "$" && command[i + 1] === "("))) return command;
			out += ch;
			if (ch === "\\" && quote === '"' && i + 1 < command.length) out += command[++i];
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			out += ch + command[++i];
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			continue;
		}
		if (ch === "#" && (i === 0 || COMMENT_START_AFTER.test(command[i - 1]))) {
			const end = command.indexOf("\n", i);
			out += end === -1 ? command.slice(i) : command.slice(i, end);
			i = end === -1 ? command.length : end - 1;
			continue;
		}
		if (ch !== ">") {
			out += ch;
			continue;
		}
		let j = i + 1;
		if (command[j] === ">" || command[j] === "|") j++;
		if (command[j] === "&") {
			out += command.slice(i, j);
			i = j - 1;
			continue;
		}
		let k = j;
		while (command[k] === " " || command[k] === "\t") k++;
		const word = command.slice(k, k + 3);
		const after = command[k + 3];
		if (word.toLowerCase() === "nul" && (after === undefined || REDIRECT_TARGET_END.test(after))) {
			out += `${command.slice(i, k)}/dev/null`;
			i = k + 2;
			continue;
		}
		out += command.slice(i, j);
		i = j - 1;
	}
	return out;
}

/**
 * The text a shell runs for `command`, shared by every path that hands a model or user command to a shell
 * (the bash tool, the terminal tools' spawn, the `!` user command). On a Windows machine a POSIX shell (Git
 * Bash) gets `nul` redirects mapped to `/dev/null` (senpi#3765); cmd.exe and PowerShell keep `nul`, their own
 * null device, and every other machine runs the command as written. `targetOs` is the platform of the machine
 * the shell runs on, and the shell is resolved only for a command that may need the mapping. A rewrite is
 * logged at debug level, so the command shown and the one run can be told apart.
 */
export function commandForShell(
	command: string,
	targetOs: () => string,
	shell: () => Pick<ShellConfig, "kind">,
): string {
	if (!/nul/i.test(command) || targetOs() !== "win32") return command;
	const { kind } = shell();
	if (kind !== "bash" && kind !== "sh") return command;
	const executed = mapWindowsNulRedirects(command);
	if (executed !== command) {
		createSessionLogger(getAgentDir()).debug("windows_nul_redirect_rewritten", {
			kind,
			count: (executed.length - command.length) / ("/dev/null".length - "nul".length),
		});
	}
	return executed;
}
