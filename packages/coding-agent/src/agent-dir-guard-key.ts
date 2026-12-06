/**
 * Where senpi's test preload installs the real-config-dir guard's full path canonicalization (links, Windows short
 * names, case folding; test/support/agent-dir-guard-path-forms.ts). It does synchronous file system work, so it stays
 * out of the session-path config module (senpi#6246 review). Its own module, so the preload can install the hook
 * without evaluating config.ts before the agent-dir quarantine has scrubbed the inherited environment.
 */
export const AGENT_DIR_GUARD_PATH_FORMS_KEY = Symbol.for("senpi.test.agentDirGuard.pathForms");
