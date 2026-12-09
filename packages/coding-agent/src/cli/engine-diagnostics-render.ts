import chalk from "chalk";
import { displayDebugLogPath } from "../core/extensions/error-notice.ts";
import { appendDebugLogEntry } from "../core/hidden-stdout-log.ts";
import type { EngineDiagnostic } from "../engine/result.ts";

/**
 * Records a settings warning's stack in the debug log. The write is best-effort, as `recordExtensionFailure` keeps
 * it: an unwritable log (a directory in its place, a full disk) must not turn a recoverable warning into a command
 * failure. Returns whether the log now holds the stack, so the terminal points at it only then.
 */
function recordSettingsStack(header: string, stack: string): boolean {
	try {
		appendDebugLogEntry(header, stack);
		return true;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return false;
	}
}

/** Prints engine diagnostics on stderr the way the package and config commands always have. */
export function renderEngineDiagnostics(diagnostics: readonly EngineDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		switch (diagnostic.kind) {
			case "project_trust":
				console.error(chalk.yellow(`Warning: ${diagnostic.message}`));
				break;
			case "settings":
				console.error(
					chalk.yellow(`Warning (${diagnostic.context}, ${diagnostic.scope} settings): ${diagnostic.message}`),
				);
				// A stack is for the debug log, never the terminal (senpi#4990).
				if (
					diagnostic.stack &&
					recordSettingsStack(`settings warning (${diagnostic.context}, ${diagnostic.scope})`, diagnostic.stack)
				) {
					console.error(chalk.dim(`Details: ${displayDebugLogPath()}`));
				}
				break;
			case "runtime": {
				const color =
					diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
				const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
				console.error(color(`${prefix}${diagnostic.message}`));
				break;
			}
			default: {
				const exhaustive: never = diagnostic;
				return exhaustive;
			}
		}
	}
}
