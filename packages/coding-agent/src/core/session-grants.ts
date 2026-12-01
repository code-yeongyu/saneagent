import type { DefaultResourceLoaderOptions } from "./resource-loader.ts";

/**
 * A session's grants (`open_session.persona.grants`, senpi#7944): an IAM-style policy. Absent, the session is
 * unrestricted; present, only the listed grants hold. The engine enforces the names below; every other well-formed
 * name passes through to the session's extensions (`ctx.session.grants`), which define and enforce their own
 * (`memory.read`, `files.write`, `secrets.use`, ...).
 */
export const SESSION_GRANT = {
	/** AGENTS.md / CLAUDE.md from the agent dir, the global path, home and the cwd's ancestors, and nested ones on reads. */
	contextFiles: "context.files",
	skills: "skills",
	promptTemplates: "prompt_templates",
	/** Extension system-prompt text; without it only handlers registered `{ policySafe: true }` change the prompt. */
	extensionsPrompt: "extensions.prompt",
	/** Enforced by the memory extension (omo's memory component), not the engine. */
	memoryRead: "memory.read",
	memoryWrite: "memory.write",
} as const;

const MAX_SESSION_GRANTS = 256;
const MAX_GRANT_NAME_LENGTH = 256;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Detail for a malformed `persona.grants`, or undefined when it is absent or well formed. */
export function sessionGrantsError(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.every(isGrantName))
		return `persona.grants must be a list of non-empty grant names of at most ${MAX_GRANT_NAME_LENGTH} characters, without surrounding whitespace or control characters.`;
	if (value.length > MAX_SESSION_GRANTS) return `persona.grants allows at most ${MAX_SESSION_GRANTS} names.`;
	return undefined;
}

// Any gateway form passes verbatim (`chat.respond@room:abc`, `files.write:/srv`); a padded name would match no
// check an extension makes, so it is refused, never trimmed.
function isGrantName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_GRANT_NAME_LENGTH &&
		value.trim() === value &&
		!CONTROL_CHARACTER.test(value)
	);
}

/** The policy a session runs under: undefined is unrestricted. */
export function sessionGrantSet(grants: readonly string[] | undefined): ReadonlySet<string> | undefined {
	return grants === undefined ? undefined : new Set(grants);
}

/** Whether `grant` holds under `grants` (an unrestricted session holds every grant). */
export function grantHolds(grants: ReadonlySet<string> | undefined, grant: string): boolean {
	return grants === undefined || grants.has(grant);
}

const NO_SKILLS = { skills: [], diagnostics: [] };
const NO_PROMPTS = { prompts: [], diagnostics: [] };

/**
 * The resource-loader options a policy-governed session is built with: without `context.files` no context file is
 * read; without `skills` / `prompt_templates` none is listed, whatever path supplied it (settings, the host's own
 * `--skill` / `--prompt-template` flags, an extension's `resources_discover`). Empty for an unrestricted session.
 */
export function grantedResourceLoaderOptions(
	grants: readonly string[] | undefined,
): Pick<
	DefaultResourceLoaderOptions,
	"noContextFiles" | "noSkills" | "noPromptTemplates" | "skillsOverride" | "promptsOverride"
> {
	const held = sessionGrantSet(grants);
	return {
		...(grantHolds(held, SESSION_GRANT.contextFiles) ? {} : { noContextFiles: true }),
		...(grantHolds(held, SESSION_GRANT.skills) ? {} : { noSkills: true, skillsOverride: () => NO_SKILLS }),
		...(grantHolds(held, SESSION_GRANT.promptTemplates)
			? {}
			: { noPromptTemplates: true, promptsOverride: () => NO_PROMPTS }),
	};
}
