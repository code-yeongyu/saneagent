import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";

/**
 * Which parts of a project skill an untrusted project may not bring (senpi#8324 ruling): a skill that can run code or
 * widen tools needs the person's trust; a skill that is only instruction text loads anyway, like the project's
 * context files.
 */

/** Frontmatter keys that start a server, name a hook, or grant tools or permissions. */
const CODE_OR_PERMISSION_KEYS = ["mcp", "hooks", "allowed-tools", "allowedTools", "permission", "permissions"] as const;
/** Files a skill folder may hold and still be only text. */
const TEXT_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".txt"]);
/** The ignore files skill discovery itself reads (senpi#5060). */
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".fdignore"]);

/** The first file under `dir` that is not instruction text, relative to `dir`; undefined when there is none. */
function firstNonTextFile(dir: string, root = dir): string | undefined {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			const found = firstNonTextFile(path, root);
			if (found !== undefined) return found;
			continue;
		}
		if (IGNORE_FILES.has(entry.name) || TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
		return relative(root, path);
	}
	return undefined;
}

/**
 * Why `skillFile` (a discovered SKILL.md, or a root markdown skill) may not load from an untrusted project; empty when
 * it is plain instruction text. A file or folder that cannot be read counts as a reason, never as text.
 */
export function untrustedProjectSkillBlockers(skillFile: string): string[] {
	const reasons: string[] = [];
	let frontmatter: Record<string, unknown>;
	try {
		({ frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(skillFile, "utf-8")));
	} catch {
		return ["unreadable skill file"];
	}
	for (const key of CODE_OR_PERMISSION_KEYS) if (frontmatter[key] !== undefined) reasons.push(`${key} frontmatter`);
	// Only a SKILL.md owns its folder; a root markdown skill shares the skills folder with its siblings.
	if (basename(skillFile) !== "SKILL.md") return reasons;
	let bundled: string | undefined;
	try {
		bundled = firstNonTextFile(dirname(skillFile));
	} catch {
		return [...reasons, "unreadable skill folder"];
	}
	if (bundled === "mcp.json") reasons.push("mcp.json");
	else if (bundled !== undefined) reasons.push(`bundled file ${bundled}`);
	return reasons;
}

/** One warning per project skill held back because the project is not trusted, saying why and how to load it. */
export function untrustedProjectSkillDiagnostics(
	skills: readonly { readonly path: string; readonly reasons: readonly string[] }[],
): ResourceDiagnostic[] {
	return skills.map(({ path, reasons }) => ({
		type: "warning",
		category: "skill-untrusted",
		path,
		message: `Skill not loaded: ${basename(path) === "SKILL.md" ? dirname(path) : path} can run code or widen tools (${reasons.join(", ")}) and this project is not trusted. Trust the project with /trust (or start with --approve) to load it.`,
	}));
}
