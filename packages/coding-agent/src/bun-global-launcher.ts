import { dirname, join } from "node:path";

export interface BunLauncherRepairCommand {
	readonly command: string;
	readonly args: string[];
	readonly display: string;
}

/**
 * Runs after the install, so it reads the entrypoint from the package that was just installed: its `bin` for this
 * executable, as npm and Bun link it (senpi#7873). A guessed path pointed the launcher at a file the package does not
 * ship. A missing entrypoint fails the step and leaves the launcher as it was rather than writing a broken one.
 */
const BUN_LAUNCHER_REPAIR_SOURCE = `
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [launcher, packageDir, executable] = process.argv.slice(1);
if (!launcher || !packageDir || !executable) throw new Error("Missing Bun launcher repair path");
const bin = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).bin;
const relative = typeof bin === "string" ? bin : bin?.[executable];
if (typeof relative !== "string") throw new Error("package.json names no bin for " + executable);
const entrypoint = join(packageDir, relative);
if (!existsSync(entrypoint)) throw new Error("Bun launcher entrypoint missing: " + entrypoint);
const quote = (value) => "'" + value.replaceAll("'", "'\\"'\\"'") + "'";
const temporary = launcher + "." + process.pid + ".tmp";
writeFileSync(temporary, "#!/bin/sh\\nexec " + quote(process.execPath) + " " + quote(entrypoint) + " \\"$@\\"\\n", { mode: 0o755 });
renameSync(temporary, launcher);
`.trim();

export function createBunLauncherRepairCommand(
	binDir: string,
	packageName: string,
	executableName: string,
): BunLauncherRepairCommand {
	const packageDir = join(dirname(binDir), "install", "global", "node_modules", ...packageName.split("/"));
	const launcher = join(binDir, executableName);
	return {
		command: "bun",
		args: ["-e", BUN_LAUNCHER_REPAIR_SOURCE, launcher, packageDir, executableName],
		display: `repair Bun launcher ${launcher}`,
	};
}
