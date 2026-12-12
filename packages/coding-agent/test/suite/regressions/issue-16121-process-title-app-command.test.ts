// oh-my-openagent#16121: under a brand whose display name differs from its command
// (OmO vs omo), process.title must be the command, not the display name. On Linux
// process.title overwrites /proc/<pid>/cmdline, and OSC 7577 resume consumers match
// the running process against the reported argv[0] (APP_COMMAND); a display-name
// title makes every report untrusted (program_differs).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "..", "src");

// Every entry point that titles the main agent process.
const TITLE_SITES = ["cli.ts", "cli-main.ts", "cli/setup.ts", "bun/runtime-setup.ts"];

describe("process.title uses APP_COMMAND (oh-my-openagent#16121)", () => {
	it.each(TITLE_SITES)("%s titles the process with the command, not the display name", (site) => {
		const source = readFileSync(join(SRC, site), "utf8");
		expect(source).toContain("process.title = APP_COMMAND;");
		expect(source).not.toContain("process.title = APP_NAME;");
	});
});
